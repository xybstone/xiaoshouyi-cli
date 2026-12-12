import argparse
import json
import re
import sqlite3
import sys
import tempfile
from pathlib import Path

try:
    import duckdb
    import polars as pl
except ImportError:
    sys.exit('请安装分析依赖 python3 -m pip install -r scripts/requirements-analysis.txt')


def components(raw):
    tags = []
    for part in re.split(r'[/，,；;、\n]+', raw):
        part = part.strip()
        if not part:
            continue
        if re.search(r'维保|保修|服务|安装|实施|support|warranty', part, re.I):
            category = 'service'
        elif re.search(r'授权|许可|软件|license|subscription|订阅', part, re.I):
            category = 'software'
        elif re.search(r'CPU|SSD|HDD|SAS|RAID|内存|网卡|硬盘|电源|导轨|硬件|网口|万兆|阵列卡', part, re.I):
            category = 'hardware'
        else:
            category = 'unclassified'
        tags.append({'raw': part, 'category': category})
    return tags


def read_snapshot(source, engine, directory, name):
    reader = source.execute('SELECT id,body FROM records WHERE object=?', (name,))
    files = []
    while batch := reader.fetchmany(10000):
        frame = pl.DataFrame(batch, schema={'id': pl.String, 'body': pl.String}, orient='row')
        frame = frame.with_columns(pl.col('id').str.strip_chars(), pl.col('body').str.strip_chars())
        file = directory / f'{name}-{len(files)}.parquet'
        frame.write_parquet(file)
        files.append(str(file))
    if files:
        engine.read_parquet(files).create_view('raw_' + name)
    else:
        engine.execute(f'CREATE TABLE raw_{name} (id VARCHAR, body VARCHAR)')


def analyze(file, bom=None):
    with tempfile.TemporaryDirectory(prefix='xsy-analysis-') as work, duckdb.connect(':memory:', config={'threads': 2}) as engine:
        source = sqlite3.connect(file.resolve().as_uri() + '?mode=ro', uri=True)
        try:
            source.execute('BEGIN')
            stamps = dict(source.execute('SELECT object,watermark FROM snapshots'))
            required = ['order', 'quoteLine'] if bom else ['order', 'quoteLine', 'orderProduct']
            if any(name not in stamps for name in required):
                raise ValueError('请先执行 xsy data sync 生成所需快照')
            for name in required:
                read_snapshot(source, engine, Path(work), name)
        finally:
            source.close()
        result = {'watermarks': {name: stamps[name] for name in required}, 'consistency': 'per_object', 'source': 'local'}
        engine.execute(r"""
            CREATE MACRO money(value) AS CASE WHEN regexp_full_match(trim(value), '-?[0-9]+(\.[0-9]{1,2}0*)?')
              THEN try_cast(value AS DECIMAL(28,2)) END;
            CREATE MACRO ref(value) AS CASE WHEN starts_with(value, '{') THEN json_extract_string(value, '$.id') ELSE value END;
            CREATE VIEW orders AS SELECT id, trim(body->>'po') AS po, ref(body->>'orderRelQuotationEntity') AS quotation,
                money(body->>'amount') AS amount, try_cast(body->>'signDate__c' AS BIGINT) AS signed_at FROM raw_order;
            CREATE VIEW lines AS SELECT id, ref(body->>'quotationDetailEntityRelQuotationEntity') AS quotation,
                money(body->>'amountDomestic') AS amount,
                coalesce(nullif(body->>'customItem26__c',''),body->>'customItem56__c','') AS specification FROM raw_quoteLine;
        """)
        if bom:
            matches = engine.execute('SELECT quotation FROM orders WHERE po=? LIMIT 2', [bom.strip()]).fetchall()
            if len(matches) != 1 or not matches[0][0]:
                raise ValueError('订单不存在、重号或没有明确的报价引用')
            rows = engine.execute('SELECT amount,specification FROM lines WHERE quotation=? ORDER BY id LIMIT 1001', [matches[0][0]]).fetchall()
            if not rows or len(rows) > 1000:
                raise ValueError('报价行缺失或超过本地单次分析上限 1000 行')
            result['lines'] = [{'lineAmount': amount, 'raw': raw, 'components': components(raw)} for amount, raw in rows]
            result['componentPricesAllocated'] = False
            return result
        engine.execute("""
            CREATE TEMP TABLE reconciled AS WITH products AS (
              SELECT ref(body->>'orderId') AS parent, sum(money(body->>'priceTotal')) AS total,
                count(*)=count(money(body->>'priceTotal')) AS valid FROM raw_orderProduct GROUP BY parent
            ), quotes AS (
              SELECT quotation,sum(amount) AS total,count(*)=count(amount) AS valid, bool_or(amount=0) AS zero FROM lines GROUP BY quotation
            ) SELECT orders.id, orders.amount, CASE WHEN signed_at BETWEEN 0 AND 253402271999999 THEN
                strftime(epoch_ms(signed_at + 28800000), '%Y-%m') END AS month,
              CASE WHEN orders.amount IS NULL OR po IS NULL OR po='' OR count(*) OVER (PARTITION BY po)<>1
                OR NOT coalesce(products.valid AND quotes.valid,false) OR NOT regexp_full_match(orders.quotation,'[1-9][0-9]*') THEN 'incomplete'
                WHEN abs(orders.amount-products.total)>0.01 OR abs(orders.amount-quotes.total)>0.01 THEN 'different'
                WHEN quotes.zero THEN 'zeroPriceReview'
                ELSE 'withinTolerance' END AS comparison
            FROM orders LEFT JOIN products ON products.parent=orders.id LEFT JOIN quotes USING (quotation)
        """)
        result['scope'] = '全部已同步订单，含负数。按北京时间签约月汇总原字段合同金额，未换汇、调整税额或拆分组件价格。'
        result['policy'] = {'version': 'domestic-v1', 'tolerance': '0.01', 'precision': 2}
        result['comparison'] = dict(engine.execute('SELECT comparison,count(*) FROM reconciled GROUP BY comparison').fetchall())
        missing = engine.execute('SELECT count(*) FROM reconciled WHERE month IS NULL OR amount IS NULL').fetchone()[0]
        result['invalidOrders'] = missing
        result['monthly'] = None if missing else [
            {'month': month, 'orders': count, 'amount': amount} for month, count, amount in
            engine.execute('SELECT month,count(*),sum(amount) FROM reconciled GROUP BY month ORDER BY month').fetchall()]
        return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('database', type=Path)
    parser.add_argument('--bom')
    args = parser.parse_args()
    try:
        print(json.dumps(analyze(args.database, args.bom), ensure_ascii=False, default=str))
    except ValueError as failure:
        sys.exit(str(failure))
    except (sqlite3.Error, duckdb.Error, pl.exceptions.PolarsError, OSError):
        sys.exit('本地快照读取或分析失败，请核对 data status、字段和分析依赖')
