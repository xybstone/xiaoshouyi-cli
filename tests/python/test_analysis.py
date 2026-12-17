import json
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4
from decimal import Decimal
from pathlib import Path

from scripts.analyze import analyze


class OfflineAnalysis(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.file = Path(directory.name) / 'warehouse.sqlite'
        self.db = sqlite3.connect(self.file)
        self.addCleanup(self.db.close)
        self.db.executescript('''
            CREATE TABLE records(object TEXT,id TEXT,body TEXT);
            CREATE TABLE snapshots(object TEXT PRIMARY KEY,watermark INTEGER);
            INSERT INTO snapshots VALUES ('order',100),('orderProduct',101),('quoteLine',102),('quote',103);
        ''')

    def add(self, name, identity, **data):
        self.db.execute('INSERT INTO records VALUES(?,?,?)', (name, str(identity), json.dumps(data)))
        self.db.commit()

    def test_amounts_cross_midnight_and_refunds_without_cartesian_multiplication(self):
        for key, amount, stamp in [(1, '100.01', 1706716799999), (2, '-20.00', 1706716800000)]:
            self.add('quote', key)
            self.add('order', key, lineItemCount=2, po=f'PO{key}', amount=amount, signDate__c=stamp, orderRelQuotationEntity={'id': key})
            for line in range(2):
                value = '50.00' if key == 1 else '-10'
                self.add('orderProduct', key*10+line, orderId=key, priceTotal=value)
                self.add('quoteLine', key*10+line, quotationDetailEntityRelQuotationEntity=key, amountDomestic=value,
                         customItem26__c='CPU / 软件许可 / 维保 / 未分类')
        report = analyze(self.file)
        self.assertEqual(report['comparison'], {'withinTolerance': 2})
        self.assertEqual([(row['month'],row['amount']) for row in report['monthly']],
                         [('2024-01',Decimal('100.01')), ('2024-02',Decimal('-20.00'))])
        bom = analyze(self.file,'PO1')
        self.assertEqual([part['category'] for part in bom['lines'][0]['components']],
                         ['hardware','software','service','unclassified'])
        self.assertFalse(bom['componentPricesAllocated'])

    def test_missing_invalid_ambiguous_and_zero_amounts_are_distinct(self):
        for key, amount, po in [(1, '0', 'a'),(2, '1.001', 'b'),(3, '10', 'c'),(4, '12', 'c'),(5, '0', 'd'),(6,'9','e')]:
            self.add('quote', key)
            self.add('order',key,lineItemCount=1,po=po,amount=amount,signDate__c=1706716800000,orderRelQuotationEntity=key)
            if key != 5:
                self.add('orderProduct',key,orderId=key,priceTotal=amount)
                self.add('quoteLine',key,quotationDetailEntityRelQuotationEntity=key,amountDomestic='9.02' if key==6 else amount)
        report=analyze(self.file)
        self.assertEqual(report['comparison'],{'incomplete':4,'different':1,'zeroPriceReview':1})
        self.assertEqual(report['invalidOrders'],1)
        self.assertIsNone(report['monthly'])
        with self.assertRaisesRegex(ValueError, '重号'):
            analyze(self.file,'c')

    def test_missing_snapshot_is_not_an_empty_report(self):
        self.db.execute('DELETE FROM snapshots WHERE object=?', ('quoteLine',))
        self.db.commit()
        with self.assertRaisesRegex(ValueError,'data sync'):
            analyze(self.file)

    def test_missing_evidence_and_dates(self):
        dates = [1767225600000, 1767225600, 1767225600000.5, '1767225600000.1', 315532800000, 4102444800000]
        for key, stamp in enumerate(dates, 1):
            self.add('order', key, po=str(key), amount=10, signDate__c=stamp,
                     orderRelQuotationEntity=None if key == 4 else key,
                     lineItemCount={1: 2, 2: None, 5: 1.2}.get(key, 1))
            if key != 3:
                self.add('quote', key)
            self.add('orderProduct', key, orderId=key, priceTotal=10)
            self.add('quoteLine', key, quotationDetailEntityRelQuotationEntity=key, amountDomestic=10)
        report = analyze(self.file)
        self.assertEqual(report['comparison'], {'incomplete': 5, 'withinTolerance': 1})
        self.assertEqual(report['incompleteReasons'], {'missingLineItemCount': 2, 'lineCountMismatch': 1,
                          'missingQuoteReference': 1, 'quoteNotVisible': 1})
        self.assertIsNone(report['monthly'])
        self.assertEqual(report['invalidOrders'], 4)
        self.db.execute("DELETE FROM snapshots WHERE object='quote'")
        self.db.commit()
        self.assertEqual(analyze(self.file)['comparison'], {'incomplete': 6})

    def modern(self):
        self.file.chmod(0o600)
        self.db.executescript("""
            ALTER TABLE snapshots ADD COLUMN generation TEXT;
            ALTER TABLE snapshots ADD COLUMN projection TEXT;
            ALTER TABLE records ADD COLUMN lookup TEXT;
            CREATE INDEX records_lookup ON records(object,lookup,id) WHERE lookup IS NOT NULL;
            CREATE TABLE warehouse_identity(scope TEXT);
        """)
        self.db.execute('INSERT INTO warehouse_identity VALUES (?)', (self.file.parent.name,))
        for name in ['order', 'orderProduct', 'quoteLine', 'quote']:
            self.db.execute('UPDATE snapshots SET generation=? WHERE object=?', (str(uuid4()), name))
        self.db.commit()

    def test_cache_generation_and_offline_reads(self):
        self.add('order', 1, po='abc', amount=1, signDate__c=1767225600000)
        self.modern()
        self.assertEqual(set(analyze(self.file, offline=True)['cache'].values()), {'temporary'})
        self.assertFalse(list(self.file.parent.glob('parquet-*')))
        self.assertEqual(set(analyze(self.file)['cache'].values()), {'published'})
        with patch('scripts.analyze.read_snapshot', side_effect=AssertionError('cache miss')):
            self.assertEqual(set(analyze(self.file, offline=True)['cache'].values()), {'hit'})
        self.db.execute("UPDATE snapshots SET generation=? WHERE object='order'", (str(uuid4()),))
        self.db.execute("UPDATE records SET body=json_set(body,'$.amount',13) WHERE object='order'")
        self.db.commit()
        report = analyze(self.file)
        self.assertEqual(report['cache'], {'order':'published','orderProduct':'hit','quoteLine':'hit','quote':'hit'})
        self.assertEqual(report['monthly'][0]['amount'], Decimal('13'))
        version = self.db.execute("SELECT generation FROM snapshots WHERE object='order'").fetchone()[0]
        part = self.file.parent / ('parquet-' + version) / '0.parquet'
        self.assertEqual(part.stat().st_mode & 0o777, 0o600)
        part.write_bytes(b'interrupted')
        self.assertEqual(analyze(self.file)['monthly'][0]['amount'], Decimal('13'))
        self.db.execute("UPDATE warehouse_identity SET scope='other'")
        self.db.commit()
        with self.assertRaisesRegex(ValueError, '绑定'):
            analyze(self.file, offline=True)

    def test_bom_uses_index_and_limits_before_materializing(self):
        self.add('order',1,po='P',orderRelQuotationEntity={'id': 4})
        self.add('quoteLine',1,quotationDetailEntityRelQuotationEntity=4,amountDomestic='9.00')
        self.modern()
        self.db.execute("UPDATE records SET lookup=CASE WHEN object='order' THEN 'P' ELSE '4' END")
        self.db.execute("INSERT INTO records VALUES ('order','2','invalid','other')")
        self.db.commit()
        with patch('scripts.analyze.read_snapshot', side_effect=AssertionError('full scan')):
            self.assertEqual(analyze(self.file,'P')['lines'][0]['lineAmount'],Decimal('9.00'))
        self.db.executemany("INSERT INTO records SELECT object,?,body,lookup FROM records WHERE object='quoteLine' AND id='1'",
                            ((str(x),) for x in range(2,1002)))
        self.db.commit()
        with self.assertRaisesRegex(ValueError, '1000'):
            analyze(self.file, 'P')

    def test_summary_cache_uses_current_watermarks_and_rejects_damage_or_other_generations(self):
        self.add('order', 1, po='p', amount='-2.01', signDate__c=1706716800000)
        self.modern()
        report = analyze(self.file)
        self.assertEqual(report['reportCache'], 'published')
        target = self.file.parent / 'reconciliation.json'
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        self.db.execute("UPDATE snapshots SET watermark=500 WHERE object='order'")
        self.db.commit()
        with patch('scripts.analyze.reconcile', side_effect=AssertionError('unneeded join')):
            cached = analyze(self.file, offline=True)
        self.assertEqual(cached['authorization'], 'local_only_not_revalidated')
        self.assertEqual(cached['watermarks']['order'], 500)
        self.assertEqual(cached['monthly'][0]['amount'], Decimal('-2.01'))
        self.assertEqual(cached['reportCache'], 'hit')
        target.write_bytes(b'broken')
        self.assertEqual(analyze(self.file, offline=True)['reportCache'], 'temporary')
        self.assertEqual(target.read_bytes(), b'broken')
        self.assertEqual(analyze(self.file)['reportCache'], 'published')
        self.db.execute("UPDATE snapshots SET generation=? WHERE object='quoteLine'", (str(uuid4()),))
        self.db.commit()
        self.assertEqual(analyze(self.file)['reportCache'], 'published')
        self.db.execute("DELETE FROM snapshots WHERE object='quote'")
        self.db.commit()
        self.assertEqual(analyze(self.file)['missingSnapshots'], ['quote'])

    def test_a_visible_matching_line_does_not_prove_an_unlinked_quote_line_is_irrelevant(self):
        self.add('order', 1, po='P', signDate__c=1706716800000, amount=10, orderRelQuotationEntity=1, lineItemCount=1)
        self.add('quote', 1)
        self.add('quoteLine', 1, quotationDetailEntityRelQuotationEntity=1, amountDomestic=10)
        self.add('quoteLine', 2, amountDomestic=9)
        self.add('orderProduct', 1, orderId=1, priceTotal=10)
        report = analyze(self.file)
        self.assertEqual(report['comparison'], {'incomplete': 1})
        self.assertEqual(report['unlinked']['quoteLines'], 1)
        self.assertEqual(report['incompleteReasons'], {'unlinkedQuoteLines': 1})

    def test_failed_conversion_never_publishes_a_partial_cache(self):
        self.modern()
        with patch('scripts.analyze.checksums', side_effect=OSError('disk error')):
            with self.assertRaises(OSError):
                analyze(self.file)
        self.assertFalse(list(self.file.parent.glob('parquet-*')))
        self.assertEqual(set(analyze(self.file)['cache'].values()), {'published'})
