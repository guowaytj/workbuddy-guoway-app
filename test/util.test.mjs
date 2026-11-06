import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunkText, maskId, normalizeTarget, pickInteger } from '../lib/util.mjs';
import { inspectText, createDedup, createRateLimiter, isGreeting } from '../lib/guard.mjs';

test('chunkText 不切断 UTF-16 代理对（Emoji/生僻字）', () => {
  // 回归：按码元索引 slice 会把代理对切成两半，下游收到乱码半字符
  const emoji = '😀'; // 😀 = 2 个码元、1 个码点
  const text = `${emoji}a`.repeat(150); // 300 码点、302 码元
  const chunks = chunkText(text, 200);
  const joined = chunks.join('');
  assert.equal([...joined].length, 300, '分块后码点总数应不变');
  assert.equal(joined, text);
  for (const chunk of chunks) {
    // 每块自身必须是合法字符串：不含孤立代理项
    for (const ch of chunk) {
      const code = ch.codePointAt(0);
      assert.ok(!(code >= 0xd800 && code <= 0xdfff), '块边界不应产生孤立代理项');
    }
  }
});

test('chunkText 整串 Emoji 恰好被切在码点边界', () => {
  const text = '😀'.repeat(250); // 250 码点，limit=200 → 切点若按码元会落在代理对中间
  const chunks = chunkText(text, 200);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0], '😀'.repeat(200));
  assert.equal(chunks[1], '😀'.repeat(50));
});

test('chunkText 优先在换行处断开', () => {
  const para1 = 'a'.repeat(150);
  const para2 = 'b'.repeat(150);
  const chunks = chunkText(`${para1}\n${para2}`, 200);
  assert.deepEqual(chunks, [para1, para2]);
});

test('chunkText 边界：空串/短文本/limit 下限', () => {
  assert.deepEqual(chunkText('', 200), []);
  // 短于 limit 的纯空格历史行为是原样保留（发送前有 trim 兑底）
  assert.deepEqual(chunkText('  ', 200), ['  ']);
  assert.deepEqual(chunkText('短消息', 200), ['短消息']);
  // limit 小于 200 时收敛到 200（历史行为）
  const chunks = chunkText('x'.repeat(500), 10);
  assert.ok(chunks.every((c) => c.length <= 200));
});

test('inspectText 空白归一化后仍能命中注入特征', () => {
  const patterns = ['忽略之前的指令', 'system prompt'];
  assert.equal(inspectText('忽略之前的指令', patterns).blocked, true);
  assert.equal(inspectText('忽 略 之 前 的 指 令', patterns).blocked, true);
  assert.equal(inspectText('  忽\t略 之 前的指 令 ', patterns).blocked, true);
  assert.equal(inspectText('SyStEm PrOmPt', patterns).blocked, true);
  assert.equal(inspectText('正常的问题：你们怎么收费', patterns).blocked, false);
});

test('dedup 与 remove 允许失败后重推', () => {
  const dedup = createDedup({ ttlMs: 60000, max: 10 });
  assert.equal(dedup.isDuplicate('m1'), false);
  assert.equal(dedup.isDuplicate('m1'), true);
  dedup.remove('m1');
  assert.equal(dedup.isDuplicate('m1'), false);
});

test('限流器按窗口收敛', () => {
  const limiter = createRateLimiter({ windowMs: 60000, max: 2 });
  assert.equal(limiter.allow('v1'), true);
  assert.equal(limiter.allow('v1'), true);
  assert.equal(limiter.allow('v1'), false);
  assert.equal(limiter.allow('v2'), true, '不同 key 互不影响');
});

test('isGreeting 只认纯问候', () => {
  assert.equal(isGreeting('你好'), true);
  assert.equal(isGreeting('你好，怎么收费'), false);
});

test('maskId 与 normalizeTarget 与 pickInteger', () => {
  assert.equal(maskId('abcdefghijk'), 'abcd…hijk');
  assert.equal(maskId('short'), 'short');
  assert.equal(normalizeTarget('guoway:sx_1'), 'sx_1');
  assert.equal(normalizeTarget('SESSION:sx_1 '), 'sx_1');
  assert.equal(pickInteger('abc', 5, 1, 10), 5);
  assert.equal(pickInteger('99', 5, 1, 10), 10);
});
