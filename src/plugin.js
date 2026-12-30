// Public MyGo plugin entry. Dependencies are scoped by scripts/build.mjs.
const audio = qualityModule.createQuality({ api: base.integration, host });
const listening = togetherModule.createTogether({ api: { ...base.integration, receivedInvitations: () => receivedInvitationsModule.receivedInvitations(base.integration) }, host });

export const account = base.account;
export const search = base.search;
export const playlists = base.playlists;
export const playlist = base.playlist;
export const createPlaylist = base.createPlaylist;
export const renamePlaylist = base.renamePlaylist;
export const deletePlaylist = base.deletePlaylist;
export const shows = base.shows;
export const show = base.show;
export const album = base.album;
export const artist = base.artist;
export const liked = base.liked;
export const isLiked = base.isLiked;
export const like = base.like;
export const addToPlaylist = base.addToPlaylist;
export const removeFromPlaylist = base.removeFromPlaylist;
export const comments = base.comments;
export const lyrics = base.lyrics;
export const stations = base.stations;
export const stationNext = base.stationNext;
export const home = base.home;

export async function signIn() {
  if (listening.status().state === 'expired') listening.forget();
  if (listening.status().roomId) throw new Error('请先退出一起听房间，再切换登录账号。');
  return base.signIn();
}
export async function signOut() {
  try { if (listening.status().roomId) await listening.leave(); }
  finally { listening.forget(); base.signOut(); }
}
export function cacheQuality({ quality }) { return audio.cacheQuality({ quality }); }
export function setSetting({ key, value }) { return audio.applySetting({ key, value }); }
// Pass per-request permissions and decoder capabilities through without writing settings.
export const stream = audio.stream;

export async function browse({ page }) {
  if (page === 'together') return listening.page();
  if (page === 'heart') {
    await base.integration.requireAccount();
    const stations = await base.stations();
    return { title: '心动模式', description: '根据我喜欢的音乐，持续接收网易云智能推荐。', sections: [{ stations: stations.filter(item => item.id === 'HEART') }] };
  }
  return base.browse({ page });
}
export async function action({ id, values = {} }) {
  if (id === 'together.create') await listening.create();
  else if (id === 'together.join') await listening.join(values.invitation);
  else if (id === 'together.leave') await listening.leave();
  else if (id === 'together.refresh' || String(id).startsWith('together.refresh:')) await listening.refresh();
  else if (id === 'together.resume') await listening.resume();
  else if (id === 'together.syncQueue') await listening.syncCurrentQueue();
  else if (id === 'together.friends') await listening.loadFriends();
  else if (id === 'together.invite') await listening.invite(values.friendId);
  else if (id === 'together.inbox') await listening.loadInvitations();
  else if (id === 'together.acceptInvitation') await listening.joinReceived(values.invitationId);
  else throw base.integration.fail('unsupported', '没有这个操作。');
  return listening.page();
}
