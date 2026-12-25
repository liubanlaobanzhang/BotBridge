import assert from 'node:assert/strict';
import test from 'node:test';
import { WxClient } from '../dist/wxClient.js';

function makeMsg(overrides = {}) {
  return {
    id: 'msg_1',
    threadId: 'wxid_user1',
    peerId: 'wxid_user1',
    senderId: 'wxid_user1',
    direction: 'incoming',
    type: 49,
    appMessageType: null,
    body: null,
    createdAt: '2026-12-25T09:35:41+00:00',
    ...overrides,
  };
}

test('parseWatchEventLine: handles message.committed and message.updated(file_upload_completed)', () => {
  const committed = WxClient.parseWatchEventLine(
    JSON.stringify({
      cursor: '10338',
      kind: 'message.committed',
      data: {
        direction: 'incoming',
        messageId: 'msg_17',
        origin: 'live',
        threadId: 'wxid_t42yhu07fqmy22',
      },
    }),
  );
  assert.equal(committed?.cursor, '10338');
  assert.equal(committed?.incoming?.kind, 'message.committed');
  assert.equal(committed?.incoming?.messageId, 'msg_17');

  const completed = WxClient.parseWatchEventLine(
    JSON.stringify({
      cursor: '10339',
      kind: 'message.updated',
      data: {
        change: 'file_upload_completed',
        direction: 'incoming',
        messageId: 'msg_17',
        origin: 'live',
        threadId: 'wxid_t42yhu07fqmy22',
      },
    }),
  );
  assert.equal(completed?.cursor, '10339');
  assert.equal(completed?.incoming?.kind, 'message.updated');
  assert.equal(completed?.incoming?.change, 'file_upload_completed');
  assert.equal(completed?.incoming?.messageId, 'msg_17');

  const otherUpdate = WxClient.parseWatchEventLine(
    JSON.stringify({
      cursor: '10340',
      kind: 'message.updated',
      data: {
        change: 'recalled',
        direction: 'incoming',
        messageId: 'msg_17',
        origin: 'live',
        threadId: 'wxid_t42yhu07fqmy22',
      },
    }),
  );
  assert.equal(otherUpdate?.cursor, '10340');
  assert.equal(otherUpdate?.incoming, undefined);
});

test('isUploadingFilePlaceholder: identifies WeChat uploading file placeholders accurately', () => {
  assert.equal(
    WxClient.isUploadingFilePlaceholder(
      makeMsg({ type: 49, appMessageType: 74, body: '[File uploading] test.docx' }),
    ),
    true,
  );
  assert.equal(
    WxClient.isUploadingFilePlaceholder(
      makeMsg({ type: 49, appMessageType: null, body: '[File uploading] test.doc' }),
    ),
    true,
  );
  assert.equal(
    WxClient.isUploadingFilePlaceholder(makeMsg({ type: 49, appMessageType: 6, body: null })),
    false,
  );
  assert.equal(
    WxClient.isUploadingFilePlaceholder(
      makeMsg({ type: 1, appMessageType: null, body: '[File uploading] plain text' }),
    ),
    false,
  );
});

test('formatMessageContent: labels completed file messages clearly', () => {
  assert.equal(
    WxClient.formatMessageContent(makeMsg({ type: 49, appMessageType: 6, body: null })),
    '[文件]',
  );
  assert.equal(
    WxClient.formatMessageContent(makeMsg({ type: 49, appMessageType: 5, body: null })),
    '[卡片/文件消息]',
  );
});
