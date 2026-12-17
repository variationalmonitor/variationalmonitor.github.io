import test from 'node:test';
import assert from 'node:assert/strict';
import {migrationWeek} from '../site/js/migration.js';
import {payerMigration,payerArrivals} from '../site/js/depth.js';

const through='2026-03-01',as_of='2026-03-02T00:00:00Z';
const file={through,as_of,dates:[through],continued:[4],fresh:[1],recent:[1],reactivated:[1],
  pay0:[3],pay1:[1],pay2:[2],pay3:[0],pay4:[0],pay5:[1]};
const doc={through,as_of,weeks:[{end:through,baseline:[[2,2],[1,1],[1,0],[0,0],[0,0],[1,1]],
  counts:[[1,0,1,0,0,0,0],[1,0,0,0,0,0,0],[0,0,0,0,0,0,1],[0,0,0,0,0,0,0],[0,0,0,0,0,0,0],[0,0,0,0,0,1,0]],
  fresh:[1,0,0,0,0,0],recent:[0,1,0,0,0,0],reactivated:[0,0,1,0,0,0]}]};

test('origin groups split into higher, same, lower and absent across the same wallets',()=>{
  const week=migrationWeek(file,0,doc);
  assert.deepEqual(week.moves.slice(0,3),[[1,1,0,0],[0,0,1,0],[0,0,0,1]]);
  const [,history]=payerMigration(file,0,doc,'all');
  const {up,same,down,off}=history.rows[0];
  assert.deepEqual([up,same,down,off],[.2,.4,.2,.2]);
  assert.equal(payerMigration(file,0,doc,'pay3')[1].rows[0].same,null);
  assert.equal(payerArrivals(file,0,doc)[0].rows[2].revived,1);
});

test('no display for stale coverage, the first-week absence mutation, missing returns or broken destination counts',()=>{
  for(const change of [w=>w.counts[0][6]+=12345, w=>w.baseline[0][1]--, w=>w.counts[2][6]=null,
    w=>w.end='2026-03-08',w=>w.baseline=[],w=>w.reactivated.reverse(),w=>w.fresh[0]=-1]){
    const copy=structuredClone(doc);
    change(copy.weeks[0]);
    assert.equal(migrationWeek(file,0,copy),null);
    assert.deepEqual(payerMigration(file,0,copy),[]);
    assert.deepEqual(payerArrivals(file,0,copy),[]);
  }
  assert.deepEqual(payerMigration(file,0,null),[]);
  assert.equal(migrationWeek(file,0,{...doc,as_of:'2026-03-09T00:00:00Z'}),null);
});
