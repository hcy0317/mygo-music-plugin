// SPDX-License-Identifier: AGPL-3.0-only
// Received invitation queries never accept a room or send a message.
const INBOX_TRANSPORT = { endpoint: 'interface3', desktop: true, keepSession: true, timeoutMs: 5000 };

function accountID(value) {
  const id = String(value ?? '');
  return /^\d+$/.test(id) && Number.isSafeInteger(Number(id)) && Number(id) > 0 ? id : '';
}

function linkTarget(value, depth = 0) {
  if (depth > 2) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password || url.port) return null;
  if (url.protocol === 'orpheus:' && url.hostname === 'open' && !url.pathname.replace(/\/$/, '') && url.searchParams.getAll('url1').length === 1) return linkTarget(url.searchParams.get('url1'), depth + 1);
  const share = url.protocol === 'https:' && url.hostname.toLowerCase() === 'st.music.163.com' && url.pathname.replace(/\/$/, '') === '/listen-together/share';
  const native = url.protocol === 'orpheus:' && url.hostname === 'nm' && url.pathname === '/play/listenTogether';
  if (!share && !native || url.searchParams.getAll('roomId').length !== 1 || url.searchParams.getAll('inviterId').length !== 1) return null;
  const roomId = url.searchParams.get('roomId');
  const inviterId = accountID(url.searchParams.get('inviterId'));
  return roomId && /^[A-Za-z0-9_-]{1,200}$/.test(roomId) && inviterId ? { roomId, inviterId } : null;
}

function shareTarget(value) {
  for (const match of String(value ?? '').matchAll(/(?:https?|orpheus):\/\/[^\s<>"'（）()]+/gi)) {
    const target = linkTarget(match[0].replace(/[，。、；！]+$/, ''));
    if (target) return target;
  }
  return null;
}

function invitationFromMessage(value) {
  let message = value;
  if (typeof message === 'string') {
    try { message = JSON.parse(message); } catch { return shareTarget(message); }
  }
  if (!message || typeof message !== 'object') return null;
  // A generic card is an invitation only when its URL is the official share route.
  for (const text of [message.msg, message.generalMsg?.nativeUrl, message.generalMsg?.webUrl]) {
    const target = shareTarget(text);
    if (target) return target;
  }
  return null;
}

function incomingInvitation(row, me) {
  const from = accountID(row.lastMsgUserId ?? row.fromUser?.userId);
  const recipient = accountID(row.toUser?.userId);
  if (!from || from === me || recipient && recipient !== me) return null;
  const target = invitationFromMessage(row.lastMsg ?? row.msg);
  if (!target || target.inviterId === me) return null;
  const sentAt = Number(row.lastMsgTime ?? row.time) || 0;
  return {
    id: String(row.lastMsgId || row.id || target.roomId + '|' + target.inviterId), ...target,
    senderName: String(row.fromUser?.nickname || row.user?.nickname || '网易云好友').trim().slice(0, 80), sentAt,
  };
}

export async function receivedInvitations(api) {
  const generation = api.generation();
  const user = await api.requireAccount();
  api.assertGeneration(generation);
  const me = accountID(user.id);
  const response = await api.eapi('/api/msg/private/users', { offset: 0, limit: 30, total: 'true' }, INBOX_TRANSPORT);
  api.assertGeneration(generation);
  if (!Array.isArray(response.msgs)) throw new Error('网易云未返回收到邀请的会话列表，请稍后重试。');
  const invitations = new Map();
  const remember = candidate => {
    if (!candidate) return;
    const identity = candidate.roomId + '|' + candidate.inviterId;
    if ((invitations.get(identity)?.sentAt ?? -1) < candidate.sentAt) invitations.set(identity, candidate);
  };
  const historyPeers = new Set();
  for (const row of response.msgs) {
    const candidate = incomingInvitation(row, me);
    remember(candidate);
    if (candidate) continue;
    const peer = [row.fromUser?.userId, row.toUser?.userId, row.user?.userId].map(accountID).find(id => id && id !== me);
    if (peer && historyPeers.size < 6) historyPeers.add(peer);
  }
  // Inspect recent histories only on the user's explicit inbox request, with a bounded request budget.
  const peers = [...historyPeers];
  for (let offset = 0; offset < peers.length; offset += 3) {
    const pages = await Promise.all(peers.slice(offset, offset + 3).map(userId => api.eapi('/api/msg/private/history', { userId, limit: 20, time: 0, total: 'true' }, INBOX_TRANSPORT)));
    api.assertGeneration(generation);
    for (const page of pages) {
      if (!Array.isArray(page.msgs)) throw new Error('网易云未返回近期邀请消息，请稍后重试。');
      for (const row of page.msgs) remember(incomingInvitation(row, me));
    }
  }
  return [...invitations.values()].sort((a, b) => b.sentAt - a.sentAt);
}
