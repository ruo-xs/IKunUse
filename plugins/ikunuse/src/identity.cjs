'use strict';

// Treat aliases as corroborating evidence. Never pick a winner on conflict.
function mergeIdentity(target, userIds, accountIds) {
  for (const [field, values] of [['userId',userIds], ['accountId',accountIds]]) {
    for (const value of values) {
      if (value == null || value === '') continue;
      if (typeof value !== 'string' || !value.trim() || (target[field] && target[field] !== value)) {
        target.identityConflict = true;
      } else target[field] = value;
    }
  }
}

function missingIdentity(source, record) {
  const fields = [];
  if (!record.userId) fields.push('用户 ID');
  if (!record.accountId) fields.push('工作区 ID');
  return fields.length ? source + '缺少' + fields.join('和') : '';
}

module.exports = { mergeIdentity, missingIdentity };
