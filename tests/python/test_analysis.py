import json
import sqlite3
import tempfile
import unittest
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
            INSERT INTO snapshots VALUES ('order',100),('orderProduct',101),('quoteLine',102);
        ''')

    def add(self, name, identity, **data):
        self.db.execute('INSERT INTO records VALUES(?,?,?)', (name, str(identity), json.dumps(data)))
        self.db.commit()

    def test_amounts_cross_midnight_and_refunds_without_cartesian_multiplication(self):
        for key, amount, stamp in [(1, '100.01', 1706716799999), (2, '-20.00', 1706716800000)]:
            self.add('order', key, po=f'PO{key}', amount=amount, signDate__c=stamp, orderRelQuotationEntity={'id': key})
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
            self.add('order',key,po=po,amount=amount,signDate__c=1706716800000,orderRelQuotationEntity=key)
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
