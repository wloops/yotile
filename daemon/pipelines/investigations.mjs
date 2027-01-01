import { fingerprint, PipelineError, plainObject, safeId } from './core.mjs';

const conclusions = ['confirmed_bug', 'not_a_bug', 'needs_more_info'];
const headings = { facts: '事实证据', impact: '影响范围', fixPlan: '修复方案', acceptanceCriteria: '验收条件', gaps: '证据缺口' };
const fields = Object.keys(headings);
export const reportKey = (batchId, issueId) => 'ir_' + fingerprint(JSON.stringify([batchId, issueId])).slice(0, 40);
export const receiptUnknown = () => Object.assign(new PipelineError('无法核实 T3 排查回执，保留待核对状态'), { code: 'RECEIPT_UNCONFIRMED' });

export function parseInvestigation(receipt) {
  const reply = typeof receipt.reply === 'string' ? receipt.reply.trim().slice(0, 24000) : '';
  if (receipt.status === 'completed') {
    const blocks = Array.from(reply.matchAll(/\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}/gi), (match) => match[1]);
    for (const source of [...blocks, reply]) {
      try {
        const report = JSON.parse(source);
        const field = (name) => Array.isArray(report[name]) && report[name].every((line) => typeof line === 'string')
          ? report[name].join('\n') : report[name];
        if (conclusions.includes(report?.conclusion) && fields.every((name) => typeof field(name) === 'string')) {
          const normalized = Object.fromEntries(fields.map((name) => [name, field(name).trim().slice(0, 3200)]));
          if (report.conclusion === 'needs_more_info' && !normalized.gaps) normalized.gaps = '报告缺少具体证据缺口';
          return { conclusion: report.conclusion, ...normalized };
        }
      } catch { /* Preserve the unstructured reply below. */ }
    }
  }
  return { conclusion: 'needs_more_info', facts: reply.slice(0, 3200), impact: '', fixPlan: '', acceptanceCriteria: '',
    gaps: receipt.status === 'completed' ? '排查回复缺少可验证的 JSON 报告，以上保留原文摘要' : '排查运行终态为 ' + receipt.status + '，缺少有效报告' };
}

export function reportText(report) {
  return ['排查结论：' + report.conclusion, ...fields.map((key) => headings[key] + '：' + (report[key] || '无'))].join('\n');
}

export function handoffText(row, adapter) {
  return ['待拍板反馈 · ' + row.title, '工单：' + (adapter.issueLink?.(row.issueId) ?? row.issueId),
    '来源：' + row.sourceKind + ' / ' + row.sourceName,
    row.report ? reportText(row.report) : '分诊：' + row.category + '\n摘要：' + row.summary,
    row.transitionReason && '工单状态待人工核对：' + row.transitionReason,
    '工单与报告仅供参考。请与主人讨论下一步，修复或发布均须另行授权。',
  ].filter(Boolean).join('\n');
}

export function validInvestigation(key, row) {
  return safeId.test(key) && plainObject(row) && row.batchId === key && typeof row.issueId === 'string' && safeId.test(row.issueId) &&
    row.investigationCommentClientId === reportKey(key, row.issueId) && ['group', 'direct', 'custom'].includes(row.sourceKind) &&
    ['sourceName', 'title', 'summary', 'projectId', 'host', 'binding'].every((field) => typeof row[field] === 'string') &&
    ['bug', 'requirement', 'question'].includes(row.category) && ['pending', 'commented', 'transitioned', 'notified'].includes(row.phase) &&
    (row.phase !== 'pending' || (typeof row.threadId === 'string' && (row.runId || row.messageId))) &&
    (row.checkout === undefined || (plainObject(row.checkout) && typeof row.checkout.branch === 'string' &&
      typeof row.checkout.baseSha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(row.checkout.baseSha))) &&
    (!row.report || (conclusions.includes(row.report.conclusion) && fields.every((name) => typeof row.report[name] === 'string')));
}
