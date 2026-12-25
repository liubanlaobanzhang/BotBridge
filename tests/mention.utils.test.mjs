import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isEmptyMentionMessage,
  isMentioningSelf,
  stripMentionTagsFromBody,
} from '../dist/mentionUtils.js';

function makeMsg(overrides = {}) {
  return {
    id: 'm1',
    threadId: '12345@chatroom',
    peerId: '12345@chatroom',
    senderId: 'wxid_user1',
    direction: 'incoming',
    type: 1,
    body: '',
    createdAt: '2026-12-25T08:00:00.000Z',
    ...overrides,
  };
}

test('isMentioningSelf: detects mentions.self, userIds, and body nicknames only', () => {
  assert.equal(
    isMentioningSelf(makeMsg({ body: 'hi', mentions: { self: true } }), 'wxid_bot', ['哈基米']),
    true,
  );
  assert.equal(
    isMentioningSelf(
      makeMsg({ body: 'hi', mentions: { userIds: ['wxid_bot'] } }),
      'wxid_bot',
      ['哈基米'],
    ),
    true,
  );
  assert.equal(
    isMentioningSelf(makeMsg({ body: '@群里的猫猫\u2005看这里' }), 'wxid_bot', ['哈基米', '群里的猫猫']),
    true,
  );
  // 引用旧消息里有 @哈基米，但当前 msg.body 与 mentions 都没 @ 自己 -> false
  assert.equal(
    isMentioningSelf(
      makeMsg({
        body: '我也觉得刚才说的没错',
        type: 49,
        quote: { id: 'old1', body: '@哈基米\u2005帮我看看' },
      }),
      'wxid_bot',
      ['哈基米'],
    ),
    false,
  );
});

test('isEmptyMentionMessage: bare mentions return true', () => {
  const names = ['哈基米', '猫猫'];
  assert.equal(
    isEmptyMentionMessage(makeMsg({ body: '@哈基米\u2005', mentions: { self: true } }), names, 'wxid_bot'),
    true,
  );
  assert.equal(
    isEmptyMentionMessage(makeMsg({ body: '@哈基米', mentions: { self: true } }), names, 'wxid_bot'),
    true,
  );
  assert.equal(
    isEmptyMentionMessage(
      makeMsg({ body: '  \u200b@哈基米\u2005\u200d  ', mentions: { self: true } }),
      names,
      'wxid_bot',
    ),
    true,
  );
  assert.equal(
    isEmptyMentionMessage(
      makeMsg({ body: '@张三\u2005@哈基米\u2005', mentions: { self: true } }),
      names,
      'wxid_bot',
    ),
    true,
  );
  // 群昵称刚改、缓存未更新时，mentions.self=true 且正文为孤立单个 @token -> true
  assert.equal(
    isEmptyMentionMessage(
      makeMsg({ body: '@新群昵称', mentions: { self: true } }),
      names,
      'wxid_bot',
    ),
    true,
  );
});

test('isEmptyMentionMessage: messages with content, quotes, links, media, or non-text return false', () => {
  const names = ['哈基米'];
  assert.equal(
    isEmptyMentionMessage(makeMsg({ body: '@哈基米\u2005解释一下', mentions: { self: true } }), names, 'wxid_bot'),
    false,
  );
  assert.equal(
    isEmptyMentionMessage(makeMsg({ body: '你怎么沉默了 @哈基米', mentions: { self: true } }), names, 'wxid_bot'),
    false,
  );
  assert.equal(
    isEmptyMentionMessage(makeMsg({ body: '@哈基米？', mentions: { self: true } }), names, 'wxid_bot'),
    false,
  );
  // 引用 + 纯 @ 算有内容
  assert.equal(
    isEmptyMentionMessage(
      makeMsg({
        body: '@哈基米',
        type: 49,
        mentions: { self: true },
        quote: { id: 'q1', body: '如果我只开语音层呢' },
      }),
      names,
      'wxid_bot',
    ),
    false,
  );
  // 链接 / 媒体 / 非文本类型 -> false
  assert.equal(
    isEmptyMentionMessage(
      makeMsg({
        body: '@哈基米\u2005',
        mentions: { self: true },
        link: { title: '某个网页', url: 'https://example.com' },
      }),
      names,
      'wxid_bot',
    ),
    false,
  );
  assert.equal(
    isEmptyMentionMessage(
      makeMsg({ body: '@哈基米\u2005', mentions: { self: true }, media: [{ id: 'f1' }] }),
      names,
      'wxid_bot',
    ),
    false,
  );
  assert.equal(
    isEmptyMentionMessage(
      makeMsg({ body: '', type: 3, mentions: { self: true } }),
      names,
      'wxid_bot',
    ),
    false,
  );
});

test('stripMentionTagsFromBody: preserves email addresses and normal text', () => {
  assert.equal(
    stripMentionTagsFromBody(
      makeMsg({ body: '@哈基米\u2005联系我 test@example.com' }),
      ['哈基米'],
      'wxid_bot',
    ),
    '联系我 test@example.com',
  );
});
