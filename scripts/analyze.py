import argparse
import hashlib
import os
import shutil
from decimal import Decimal, InvalidOperation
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


# Only persist columns needed for reconciliation. BOM text stays in SQLite.
SCHEMA = {
    'order': ['id', 'po', 'quotation', 'amount', 'signed', 'declared'],
    'orderProduct': ['id', 'parent', 'amount'],
    'quoteLine': ['id', 'quotation', 'amount'],
    'quote': ['id'],
}


def scalar(value):
    return str(value).strip() if type(value) in (str, int) else None


def reference(value):
    if isinstance(value, dict):
        value = value.get('id')
    return str(value) if re.fullmatch(r'[1-9][0-9]{0,39}', str(value)) else None


def project(name, identity, body):
    if name == 'quote':
        return (identity,)
    row = json.loads(body, parse_float=str)
    if name == 'order':
        return (identity, scalar(row.get('po')), reference(row.get('orderRelQuotationEntity')),
                scalar(row.get('amount')), scalar(row.get('signDate__c')), scalar(row.get('lineItemCount')))
    if name == 'orderProduct':
        return identity, reference(row.get('orderId')), scalar(row.get('priceTotal'))
    return identity, reference(row.get('quotationDetailEntityRelQuotationEntity')), scalar(row.get('amountDomestic'))


def read_snapshot(source, directory, name):
    reader = source.execute('SELECT id, body FROM records WHERE object=?', (name,))
    schema = {column: pl.String for column in SCHEMA[name]}
    parts = []
    while True:
        batch = reader.fetchmany(10000)
        if not batch and parts:
            return parts
        rows = [project(name, *record) for record in batch]
        file = directory / f'{len(parts)}.parquet'
        pl.DataFrame(rows, schema=schema, orient='row').write_parquet(file)
        file.chmod(0o600)
        parts.append(file)
        if not batch:
            return parts


def private(path, directory=False):
    info = path.lstat()
    return (not path.is_symlink() and (path.is_dir() if directory else path.is_file())
            and (not hasattr(os, 'geteuid') or (info.st_uid == os.geteuid() and not info.st_mode & 0o077)))


def checksums(parts):
    hashes = []
    for part in parts:
        if not private(part):
            raise OSError('非私有列式缓存')
        with part.open('rb') as stream:
            digest = hashlib.sha256()
            while block := stream.read(1024 * 1024):
                digest.update(block)
        hashes.append(digest.hexdigest())
    return hashes


# Only derived aggregates are reusable. Always obtain provenance, watermarks and
# authorization from the current SQLite read transaction, including offline.
REPORT_FIELDS = ('unlinked', 'scope', 'policy', 'comparison', 'incompleteReasons', 'invalidOrders', 'monthly')


def report_key(file, snapshots, required):
    if (not all(re.fullmatch('[0-9a-f-]{36}', snapshots[name].get('generation') or '') for name in required)
            or not private(file.parent, True) or not private(file)):
        return None
    sources = [[name, snapshots[name]['generation'], snapshots[name].get('projection')] for name in required]
    # Bump when column extraction, reconciliation or reporting semantics change.
    return [1, file.parent.name, sources]


def read_report(target, key):
    try:
        if not private(target) or target.stat().st_size > 1024 * 1024:
            return None
        envelope = json.loads(target.read_bytes())
        text = envelope['payload']
        if hashlib.sha256(text.encode()).hexdigest() != envelope['sha256']:
            return None
        saved = json.loads(text)
        if saved['key'] != key:
            return None
        report = {k: saved['result'][k] for k in REPORT_FIELDS}
        for month in report['monthly'] or []:
            month['amount'] = Decimal(month['amount'])
        return report
    except (OSError, ValueError, TypeError, AttributeError, KeyError, InvalidOperation):
        return None


def publish_report(file, target, key, result, work):
    try:
        aggregates = {name: result[name] for name in REPORT_FIELDS}
        text = json.dumps({'key': key, 'result': aggregates}, default=str)
        stage = Path(work) / 'summary.json'
        stage.write_text(json.dumps({'payload': text, 'sha256': hashlib.sha256(text.encode()).hexdigest()}))
        stage.chmod(0o600)
        # Check for newer publications before replacing another reader's cache.
        latest = sqlite3.connect(file.as_uri() + '?mode=ro', uri=True)
        try:
            latest.row_factory = sqlite3.Row
            states = {row['object']: dict(row) for row in latest.execute('SELECT * FROM snapshots')}
            names = [name for name in ('order', 'quoteLine', 'orderProduct', 'quote') if name in states]
            if report_key(file, states, names) != key:
                return 'temporary'
            stage.replace(target)
        finally:
            latest.close()
        return 'published'
    except (OSError, sqlite3.Error):
        return 'temporary'


def load_columns(source, engine, file, work, name, snapshot, offline):
    version = snapshot.get('generation')
    key = [1, name, version, snapshot.get('projection')]
    target = None
    if re.fullmatch('[0-9a-f-]{36}', version or '') and private(file.parent, True) and private(file):
        target = file.parent / ('parquet-' + version)
    table = 'raw_' + name
    if target:
        try:
            manifest = target / 'manifest.json'
            if private(target, True) and private(manifest) and manifest.stat().st_size < 1024 * 1024:
                meta = json.loads(manifest.read_text())
                if isinstance(meta, dict) and meta.get('key') == key and isinstance(meta.get('parts'), list) and meta['parts']:
                    parts = [target / f'{i}.parquet' for i in range(len(meta['parts']))]
                    if checksums(parts) == meta['parts']:
                        # Materialize while files exist. A concurrent sync may retire this generation.
                        engine.read_parquet(list(map(str, parts))).create(table)
                        return 'hit'
        except (OSError, ValueError, duckdb.Error):
            pass
    with tempfile.TemporaryDirectory(dir=work) as directory:
        stage = Path(directory)
        parts = read_snapshot(source, stage, name)
        engine.read_parquet(list(map(str, parts))).create(table)
        if not target or offline:
            return 'temporary'
        manifest = stage / 'manifest.json'
        manifest.write_text(json.dumps({'key': key, 'parts': checksums(parts)}))
        manifest.chmod(0o600)
        try:
            # Publish only a complete directory. Never replace another reader's cache.
            stage.rename(target)
        except OSError:
            return 'temporary'
        # If the writer already retired this generation during conversion, clean it up.
        latest = sqlite3.connect(file.as_uri() + '?mode=ro', uri=True)
        try:
            current = latest.execute('SELECT generation FROM snapshots WHERE object=?', (name,)).fetchone()
            if current != (version,):
                shutil.rmtree(target, ignore_errors=True)
                return 'temporary'
        finally:
            latest.close()
        return 'published'


def bom_lines(source, snapshots, order_no):
    def lookup(name, field, value, limit):
        indexed = snapshots[name].get('generation')
        if indexed:
            expr = 'lookup'
        else:
            # Read-only compatibility for warehouses created before the lookup index.
            expr = ("trim(json_extract(body,'$.po'))" if name == 'order' else
                    f"cast(coalesce(json_extract(body,'$.{field}.id'), json_extract(body,'$.{field}')) as text)")
        index = ' INDEXED BY records_lookup' if indexed else ''
        sql = f'SELECT body FROM records{index} WHERE object=? AND {expr}=? ORDER BY id LIMIT ?'
        return [json.loads(row[0], parse_float=str) for row in source.execute(sql, (name, value, limit))]

    orders = lookup('order', 'po', order_no.strip(), 2)
    quotation = reference(orders[0].get('orderRelQuotationEntity')) if len(orders) == 1 else None
    if not quotation or scalar(orders[0].get('po')) != order_no.strip():
        raise ValueError('订单不存在、重号或没有明确的报价引用')
    field = 'quotationDetailEntityRelQuotationEntity'
    rows = lookup('quoteLine', field, quotation, 1001)
    if not rows or len(rows) > 1000 or any(reference(row.get(field)) != quotation for row in rows):
        raise ValueError('报价行缺失、关联异常或超过本地单次分析上限 1000 行')
    result = []
    for row in rows:
        raw = row.get('customItem26__c') or row.get('customItem56__c') or ''
        amount = scalar(row.get('amountDomestic')) or ''
        value = Decimal(amount) if re.fullmatch(r'-?[0-9]{1,26}(?:\.[0-9]{1,2}0*)?', amount) else None
        result.append({'lineAmount': value, 'raw': raw, 'components': components(str(raw))})
    return result


def analyze(file, bom=None, offline=False):
    file = file.resolve()
    source = sqlite3.connect(file.as_uri() + '?mode=ro', uri=True)
    source.row_factory = sqlite3.Row
    try:
        source.execute('PRAGMA trusted_schema=OFF')
        source.execute('BEGIN')
        snapshots = {row['object']: dict(row) for row in source.execute('SELECT * FROM snapshots')}
        required = ['order', 'quoteLine'] if bom is not None else ['order', 'quoteLine', 'orderProduct']
        if bom is None and 'quote' in snapshots:
            required.append('quote')
        if any(name not in snapshots for name in required):
            raise ValueError('请先执行 xsy data sync 生成所需快照')
        if offline:
            if any(not snapshots[name].get('generation') for name in required) or not source.execute(
                    'SELECT 1 FROM warehouse_identity WHERE scope=?', (file.parent.name,)).fetchone():
                raise ValueError('快照未绑定到当前账号，请先在线执行 data sync --full')
        result = {'watermarks': {name: snapshots[name]['watermark'] for name in required},
                  'published': {name: snapshots[name].get('published') for name in required},
                  'consistency': 'per_object', 'source': 'local', 'offline': offline,
                  'authorization': 'local_only_not_revalidated' if offline else 'session_checked'}
        if bom is not None:
            if not bom.strip():
                raise ValueError('订单号不能为空')
            result['lines'] = bom_lines(source, snapshots, bom)
            result['componentPricesAllocated'] = False
            return result
        if 'quote' not in snapshots:
            result['missingSnapshots'] = ['quote']
        key = report_key(file, snapshots, required)
        target = file.parent / 'reconciliation.json'
        if key:
            saved = read_report(target, key)
            if saved is not None:
                return {**result, **saved, 'reportCache': 'hit', 'cache': dict.fromkeys(required, 'hit')}
        parent = None if offline or not private(file.parent, True) else file.parent
        with tempfile.TemporaryDirectory(prefix='xsy-analysis-', dir=parent) as work, \
                duckdb.connect(':memory:', config={'threads': 2}) as engine:
            engine.execute('SET temp_directory = ?', [work])
            result['cache'] = {name: load_columns(source, engine, file, work, name, snapshots[name], offline)
                               for name in required}
            if 'quote' not in snapshots:
                engine.execute('CREATE TABLE raw_quote(id VARCHAR)')
            reconcile(engine, result)
            result['reportCache'] = publish_report(file, target, key, result, work) if key and not offline else 'temporary'
            return result
    finally:
        source.close()


def reconcile(engine, result):
    result['unlinked'] = {
        'orderProducts': engine.execute('SELECT count(*) FROM raw_orderProduct WHERE parent IS NULL').fetchone()[0],
        'quoteLines': engine.execute('SELECT count(*) FROM raw_quoteLine WHERE quotation IS NULL').fetchone()[0],
    }
    engine.execute(r"""
        CREATE MACRO money(value) AS CASE WHEN regexp_full_match(value, '-?[0-9]+(\.[0-9]{1,2}0*)?')
            THEN try_cast(value AS DECIMAL(28,2)) END;
        CREATE VIEW orders AS SELECT id, po, quotation, money(amount) AS amount,
            CASE WHEN regexp_full_match(signed, '[0-9]+') THEN try_cast(signed AS BIGINT) END AS signed_at,
            CASE WHEN regexp_full_match(declared, '[0-9]+(\.0+)?') THEN try_cast(declared AS BIGINT) END AS expected
            FROM raw_order;
        CREATE TEMP TABLE reconciled AS WITH products AS (
            SELECT parent, sum(money(amount)) AS total, count(*) AS visible,
              count(*)=count(money(amount)) AS valid FROM raw_orderProduct GROUP BY parent
        ), quotes AS (
            SELECT quotation,sum(money(amount)) AS total,count(*)=count(money(amount)) AS valid,
              bool_or(money(amount)=0) AS zero FROM raw_quoteLine GROUP BY quotation
        ), evidence AS (
            SELECT orders.id, orders.amount, CASE WHEN signed_at >= 315532800000 AND signed_at < 4102444800000 THEN
              strftime(epoch_ms(signed_at + 28800000), '%Y-%m') END AS month,
              CASE WHEN orders.amount IS NULL THEN 'invalidAmount'
                WHEN po IS NULL OR po='' OR count(*) OVER (PARTITION BY po)<>1 THEN 'invalidOrderNumber'
                WHEN expected IS NULL THEN 'missingLineItemCount'
                WHEN expected<>coalesce(products.visible,0) THEN 'lineCountMismatch'
                WHEN orders.quotation IS NULL THEN 'missingQuoteReference'
                WHEN parent_quote.id IS NULL THEN 'quoteNotVisible'
                WHEN NOT coalesce(products.valid,false) THEN 'missingOrInvalidProducts'
                WHEN NOT coalesce(quotes.valid,false) THEN 'missingOrInvalidQuoteLines'
                WHEN EXISTS (SELECT 1 FROM raw_quoteLine WHERE quotation IS NULL) THEN 'unlinkedQuoteLines' END AS reason,
              abs(orders.amount-products.total)>0.01 OR abs(orders.amount-quotes.total)>0.01 AS different,
              quotes.zero AS zero
            FROM orders LEFT JOIN products ON products.parent=orders.id LEFT JOIN quotes USING (quotation)
                LEFT JOIN raw_quote parent_quote ON parent_quote.id=orders.quotation
        ) SELECT *, CASE WHEN reason IS NOT NULL THEN 'incomplete'
            WHEN different THEN 'different' WHEN zero THEN 'zeroPriceReview' ELSE 'withinTolerance' END AS comparison
          FROM evidence
    """)
    result['scope'] = '全部已同步订单，含负数。按北京时间签约月汇总合同金额，未换汇、调整税额或拆分组件价格。报价只核验可见主单和可见行。'
    result['policy'] = {'version': 'domestic-v2', 'tolerance': '0.01', 'precision': 2}
    result['comparison'] = dict(engine.execute('SELECT comparison,count(*) FROM reconciled GROUP BY comparison').fetchall())
    result['incompleteReasons'] = dict(engine.execute(
        'SELECT reason,count(*) FROM reconciled WHERE reason IS NOT NULL GROUP BY reason').fetchall())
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
    parser.add_argument('--offline', action='store_true')
    args = parser.parse_args()
    try:
        print(json.dumps(analyze(args.database, args.bom, args.offline), ensure_ascii=False, default=str))
    except ValueError as failure:
        sys.exit(str(failure))
    except (sqlite3.Error, duckdb.Error, pl.exceptions.PolarsError, OSError):
        sys.exit('本地快照读取或分析失败，请核对 data status、字段和分析依赖')
