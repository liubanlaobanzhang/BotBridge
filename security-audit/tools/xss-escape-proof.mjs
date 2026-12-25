// Pure string/DOM-handler simulation; no browser is launched.
// Mirrors public/index.html escapeHtml() and the inline handler built at line 4893.
function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const maliciousDisplayName = "x');globalThis.name='XSS_OK';//";
const chatId = '12345678@chatroom';
const renderedHandler = `addWatchChat('${escapeHtml(chatId)}', '${escapeHtml(maliciousDisplayName)}', 'group')`;
const semanticHandler = renderedHandler.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

globalThis.name = "NOT_EXECUTED";
const result = new Function('addWatchChat', semanticHandler)((id, displayName, kind) => ({ id, displayName, kind }));
process.stdout.write(JSON.stringify({
  inputDisplayName: maliciousDisplayName,
  escapedStillContainsRawSingleQuote: escapeHtml(maliciousDisplayName).includes("'"),
  renderedHandler,
  executedOnClick: globalThis.name === 'XSS_OK',
  globalNameAfterHandler: globalThis.name,
  proof: result,
}, null, 2) + '\n');
