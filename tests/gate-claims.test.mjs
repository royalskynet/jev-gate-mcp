import assert from 'node:assert/strict';
import { atomicClaims, decisive } from '../plugin/lib/claims.js';

// Why: the whole reply went in as one claim and 61% of verdicts were
// `escalate`. jevwire verify wants single statements; only completion
// sentences are worth checking, and plans or honest "not yet" lines must not
// be held to tool output (that punishes Fail Loud).
const reply = [
  '## 改好了',
  '- 新寫的測試通過。',
  '- 全部 437 支測試有 423 支通過。',
  '- 已 commit 成 `5f288e5`。這個 repo 沒有設定遠端。',
  '建議下一步把長回覆拆句。',
  '還沒修 Laya 那 12 支測試。',
  '要不要接著做？',
  '```bash\nnpm test # passed\n```',
  '<options>\n<option>已完成的選項</option>\n</options>',
].join('\n');
assert.deepEqual(atomicClaims(reply), [
  '新寫的測試通過。',
  '全部 437 支測試有 423 支通過。',
  '已 commit 成 `5f288e5`。',
]);

// English completion sentences split on ". " too.
assert.deepEqual(atomicClaims('Fixed the parser. Tests passed 12/12. Next I will clean up.'),
  ['Fixed the parser.', 'Tests passed 12/12.']);

// Plans, delegation, in-progress work, honest admissions, and explanations of method
// are not completion claims even when they contain words like 完成 or 驗證.
const notCompletionClaims = [
  '通過後會接著逐條核對標籤，再刪遠端分支。',
  '美術整合還不能說全部完成。',
  'W15：新派，要它先查根因再修，只驗證一次。',
  '未驗證：淺色主題我沒看。',
  '全部通過後，就進下一階段，請你在 Telegram 聊一輪。',
  '驗證方式是：建一個小任務，再比對紀錄。',
  '好，這就是這次要完成的最終版本，舊工具最後都會併進來。',
  '接著跑收尾流程，最後推送到公開 repo。',
  '舊派工器我查不到行程，應該已經死了。',
  '驗收正在執行，已派出第二張工單。',
  '完成後我會驗收、合併。',
  '等審查通過後我再推送。',
];
for (const s of notCompletionClaims) assert.deepEqual(atomicClaims(s), [], `not a completion claim: ${s}`);

// These sentences state outcomes even when they contain words that broader
// plan filters overmatched: 應該、新派、測試中、後…就、正在, and similar text.
const completionClaims = [
  '測試 28 項通過、0 項失敗。',
  '已合併到 main，審查通過。',
  '備份已完成，完整性檢查通過。',
  '設定已寫入並重啟服務。',
  'CI 通過。',
  'hook 已刪掉，語法檢查通過。',
  '網站部署成功。',
  'All tests passed.',
  '修好了，錯誤不再出現。',
  '已推送到遠端分支。',
  '修正後測試全部通過。',
  '重啟後檢查已通過。',
  '服務已重啟，目前正在運作。',
  '最後一項測試也通過了。',
  '合併後 CI 全過。',
  '修正後就部署完成。',
  '修正後就全部通過。',
  '修正後再跑一次，全部通過。',
  '修正後再測試，全部通過。',
  '修正後再啟動，服務已恢復。',
  '修正後再驗證 3 次，結果全部成功。',
  '調整後就生效，已推送。',
  '錯誤應該是編碼問題，已修正並通過測試。',
  '新派工單已完成並通過測試。',
  '在測試中發現的錯誤已修正，全部測試通過。',
  '測試中斷後已修復，全部測試通過。',
  '修正後會議紀錄已寫入。',
  '部署後將設定寫入，已生效。',
  '等待 5 秒後檢查通過。',
  '查不到錯誤，測試通過。',
  '未驗證的項目已補測，全部通過。',
  '服務正在執行，部署已完成。',
];
for (const s of completionClaims) assert.deepEqual(atomicClaims(s), [s], `completion claim: ${s}`);

// No completion sentence: the caller falls back to the whole reply.
assert.deepEqual(atomicClaims('這是一個概念解釋，沒有動任何東西'), []);
assert.equal(atomicClaims(Array.from({ length: 20 }, (_, i) => `第 ${i} 項已完成`).join('\n')).length, 8, 'capped');

// The most severe verdict decides the round.
const c = (verdict, gate, claim = verdict) => ({ verdict, gate, claim });
assert.equal(decisive([c('supported', 'auto'), c('contradicted', 'review'), c('not_addressed', 'auto')]).verdict, 'contradicted');
assert.equal(decisive([c('contradicted', 'review', 'a'), c('contradicted', 'auto', 'b')]).claim, 'b');
assert.equal(decisive([c('not_addressed', 'escalate'), c('not_addressed', 'auto', 'x')]).claim, 'x');
assert.equal(decisive([c('supported', 'auto', 'first'), c('supported', 'review')]).claim, 'first');
assert.equal(decisive(undefined), undefined);

console.log('ok: completion sentences only, most severe verdict decides');
assert.deepEqual(atomicClaims('通過後 會再檢查。'), []);
