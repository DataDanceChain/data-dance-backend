const {test} = require('node:test');
const assert = require('node:assert/strict');
const {PrismaClient,Prisma} = require('@prisma/client');
const {reconcile} = require('../../scripts/commerce-reconcile');
const url=process.env.TEST_DATABASE_URL;
if (!url || !/\/[^/?]*test[^/?]*(\?|$)/.test(url)) throw Error('Isolated test DB required');
test('read-only invoice checks handle split payment, unconfirmed, void and mixed currencies', async t=>{
  const client=new PrismaClient({datasources:{db:{url}}});
  t.after(()=>client.$disconnect());
  const db={$transaction:(work,opts)=>client.$transaction(tx=>work({
    $executeRaw:(...args)=>tx.$executeRaw(...args),
    async $queryRaw(sql){
      const [mode]=await tx.$queryRaw`SHOW transaction_read_only`;
      assert.equal(mode.transaction_read_only,'on');
      return tx.$queryRaw(Prisma.sql`
        WITH "PurchaseOrder"(id,currency,status) AS (VALUES ('o','USD','paid')),
        "Invoice"(id,"orderId",currency,total,status) AS (VALUES
          (1,'o','USD',10,'paid'),(2,'o','USD',10,'partial'),(3,'o','USD',10,'void'),
          (4,'o','USD',10,'paid'),(5,'o','USD',10,'paid'),(6,'o','USD',10,'issued'),(7,'o','USD',-10,'issued')),
        "Payment"("invoiceId","orderId",currency,amount,status) AS (VALUES
          (1,'o','USD',4,'confirmed'),(1,'o','USD',6,'confirmed'),(2,'o','USD',3,'confirmed'),
          (4,'o','THB',10,'confirmed'),(5,'o','USD',11,'confirmed'),(6,'o','USD',3,'pending'),
          (6,'o','USD',3,'confirmed'))
        ${sql}`);
    }
  }),opts)};
  assert.deepEqual(await reconcile(db),{invoices:6,requiresReview:2,unsupported:0,statusMismatch:1,orderReview:0,overpaid:1,status:'alert'});
});
