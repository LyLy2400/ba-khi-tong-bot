const dns = require('node:dns');
try { dns.setDefaultResultOrder('ipv4first'); } catch {}
try { require('node:net').setDefaultAutoSelectFamily(false); } catch {}

const {
  Client, GatewayIntentBits, EmbedBuilder, SlashCommandBuilder,
  ChannelType, PermissionFlagsBits, AuditLogEvent, ActivityType
} = require('discord.js');
const express = require('express');

// ====== WEB KEEP-ALIVE ======
const app = express();
app.get('/', (req, res) => res.send('🐉 Hệ Thống Bá Khí đang trấn giữ 24/7!'));
app.listen(process.env.PORT || 3000, () => console.log('Web keep-alive đã chạy'));

process.on('unhandledRejection', e => console.error('⚠️ UnhandledRejection:', e));
process.on('uncaughtException', e => console.error('⚠️ UncaughtException:', e));

// ====== CẤU HÌNH ======
const MAX_AUTO = 3;
const LOCK_MS = 10 * 60 * 1000;
const RAID_WIN = 30 * 1000;
const RAID_MS = 10 * 60 * 1000;
const RAID_THRESHOLD = 10;
const ANOM_WIN = 10 * 1000;

const ALLOWED_BOTS = (process.env.ALLOWED_BOTS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

const SAFE_ROLES = (process.env.SAFE_ROLES || 'tông chủ,tạp vụ nha đầu ngốc')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

// ====== BOT ======
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildPresences,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildWebhooks,
    GatewayIntentBits.GuildModeration
  ],
  rest: { timeout: 30000 }
});

client.on('error', e => console.error('⚠️ Client error:', e.message));
client.on('shardError', e => console.error('⚠️ Shard error:', e.message));
client.on('shardDisconnect', (e, id) => console.warn(`⚠️ Shard ${id} disconnect:`, e?.code || e));
client.on('shardReconnecting', id => console.log(`🔄 Shard ${id} reconnecting...`));
client.on('shardResume', (id, replayed) => console.log(`✅ Shard ${id} resumed (replayed ${replayed})`));

// ====== TRẠNG THÁI ======
const trustedBots = new Set();
const auditCache = new Set();
const anomalies = new Map();
const spamMap = new Map();
const repeatMap = new Map();
const warns = new Map();
const tempVoices = new Map();

let punishTimes = [];
let lockedUntil = 0;
let raidJoins = [];
let raidUntil = 0;
let sweepBusy = false;

// ====== TIỆN ÍCH ======
function vnTime(d = new Date()) {
  const t = new Date(d.getTime() + 7 * 3600000);
  const p = n => String(n).padStart(2, '0');
  return `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())} - ${p(t.getUTCDate())}/${p(t.getUTCMonth() + 1)}/${t.getUTCFullYear()}`;
}

function findText(g, re) {
  return g?.channels?.cache?.find(c => c.type === ChannelType.GuildText && re.test(c.name));
}

const chExile = g => findText(g, /trục[- ]?xuất|truc[- ]?xuat/i);
const chWelcome = g => findText(g, /bái[- ]?sư|bai[- ]?su|chào[- ]?mừng|welcome|nhập[- ]?môn|nhap[- ]?mon/i);
const chFarewell = g => findText(g, /phi[- ]?thăng|phi[- ]?thang|tạm[- ]?biệt|goodbye|tiễn/i);
const chBanTra = g => findText(g, /bàn[- ]?trà|ban[- ]?tra/i);
const chNgoaiDao = g => findText(g, /ngoại[- ]?đạo|ngoai[- ]?dao/i);
const chLog = g => findText(g, /nhật[- ]?kí|nhật[- ]?ký|nhat[- ]?ky|audit[- ]?log/i);

// ====== BẢO VỆ ======
function getTLPos(g) {
  const r = g.roles.cache.find(x => /trưởng lão|truong lao/i.test(x.name));
  return r ? r.position : null;
}

function isTongChu(m) {
  if (!m) return false;
  if (m.id === m.guild.ownerId) return true;
  return m.roles.cache.some(r => /tông chủ|tong chu|phó tông chủ/i.test(r.name));
}

function isProtected(m) {
  if (!m) return true;
  if (m.id === m.guild.ownerId) return true;
  if (m.user?.bot) return true;
  if (isTongChu(m)) return true;
  if (m.roles.cache.some(r => /trưởng lão|phó tông chủ|tông chủ|truong lao/i.test(r.name))) return true;
  const pos = getTLPos(m.guild);
  return pos !== null && m.roles.highest.position >= pos;
}

function canAssign(g, role) {
  if (!role || role.managed) return { ok: false, reason: 'Role không hợp lệ hoặc là role tích hợp.' };
  const me = g.members.me;
  if (!me) return { ok: false, reason: 'Bot không ở server.' };
  if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    return { ok: false, reason: 'Bot thiếu quyền Quản lý vai trò (Manage Roles).' };
  }
  if (role.position >= me.roles.highest.position) {
    return { ok: false, reason: `Role ${role.name} nằm ngang hoặc trên role cao nhất của bot.` };
  }
  return { ok: true };
}

function isSafeRole(role) {
  if (!role) return false;
  const l = role.name.toLowerCase();
  if (SAFE_ROLES.some(k => l.includes(k))) return true;
  if (role.managed && role.tags?.botId && trustedBots.has(role.tags.botId)) return true;
  return false;
}

const DANGER_NAMES = ['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'BanMembers', 'KickMembers'];
const DANGER_FLAGS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.KickMembers
];

async function removeDangerPerms(role) {
  try {
    const safe = role.permissions.toArray().filter(p => !DANGER_NAMES.includes(p));
    await role.setPermissions(safe);
    return true;
  } catch (e) { console.error('Lỗi gỡ quyền role:', e.message); return false; }
}

// ====== CIRCUIT BREAKER ======
function canAutoPunish() {
  const now = Date.now();
  if (now < lockedUntil) return false;
  punishTimes = punishTimes.filter(t => now - t < 60000);
  return punishTimes.length < MAX_AUTO;
}

function recordPunish() {
  const now = Date.now();
  punishTimes.push(now);
  if (punishTimes.length >= MAX_AUTO) {
    lockedUntil = now + LOCK_MS;
    console.log('🛑 KHÓA AN TOÀN 10 PHÚT DO XỬ LÝ QUÁ NHIỀU!');
  }
}

// ====== GỬI LOG ======
async function sendLog(g, embed, ping = false) {
  try {
    const ch = chLog(g) || chExile(g);
    if (!ch) { console.warn('⚠️ Không có kênh nhật ký/trục xuất.'); return false; }
    const payload = { embeds: [embed] };
    if (ping && g.ownerId) payload.content = `<@${g.ownerId}>`;
    await ch.send(payload);
    return true;
  } catch (e) {
    console.error('❌ Lỗi gửi log (kiểm tra quyền bot ở kênh nhật ký):', e.message);
    return false;
  }
}

async function sendExile(g, { title, target, reason, action = 'TRỤC XUẤT', actorTag = 'Hệ Thống Bá Khí', protectedCase = false }) {
  try {
    const tText = target ? `${target.tag || target.username || target.id} (${target.id})` : 'Không xác định';
    const finalTitle = title || (protectedCase ? '⚠️ CẢNH BÁO AN NINH — CHỜ TÔNG CHỦ' : '🚫 THIÊN ĐẠO TRỤC XUẤT');
    const embed = new EmbedBuilder().setColor(protectedCase ? 0xF39C12 : 0xE74C3C).setTitle(finalTitle).setTimestamp();

    if (protectedCase) {
      embed.setDescription(
        `⚠️ **Phát hiện bất thường nhưng đối tượng thuộc diện bảo vệ (Trưởng Lão trở lên / Tông Chủ / Bot).**\n` +
        `Hệ thống **KHÔNG tự động xử lý** để tránh sai sót.\n\n` +
        `**Đối tượng:** ${tText}\n**Dấu hiệu:** ${reason}`
      );
    } else {
      embed.setDescription(
        `Thiên đạo lẫn cả toàn tông đã thấy sự bẩn bửa, súc sinh của bạn.\n\n` +
        `**Kẻ phạm tội:** ${tText}\n**Tội trạng:** ${reason}\n\n` +
        `Bạn đã bị trời đất phế căn cơ, tước bỏ mọi tư cách đệ tử Bá Khí Tông và **CÚT ĐI**!`
      );
    }

    embed.addFields(
      { name: 'Hình phạt', value: action, inline: true },
      { name: 'Người thực thi', value: actorTag, inline: true },
      { name: 'Thời gian', value: vnTime(), inline: true }
    );
    await sendLog(g, embed, protectedCase);
  } catch (e) { console.error('Lỗi sendExile:', e.message); }
}

// ====== XỬ LÝ AN TOÀN ======
async function safePunish(g, member, type, reason, actorTag = 'Hệ Thống Bá Khí') {
  if (!member) return { ok: false };
  if (member.id === g.ownerId || member.id === client.user.id || member.user.bot) {
    await sendExile(g, { target: member.user, reason, action: 'KHÔNG XỬ LÝ (ĐỐI TƯỢNG BẢO VỆ)', actorTag, protectedCase: true });
    return { ok: false };
  }
  if (isProtected(member)) {
    await sendExile(g, { target: member.user, reason, action: 'KHÔNG TỰ ĐỘNG XỬ LÝ (ROLE TRƯỞNG LÃO TRỞ LÊN)', actorTag, protectedCase: true });
    return { ok: false };
  }
  if (!canAutoPunish()) {
    await sendExile(g, { target: member.user, reason: `${reason} (Bị khóa do xử lý quá nhiều trong 1 phút)`, action: 'TẠM KHÓA - CHỜ TÔNG CHỦ', actorTag, protectedCase: true });
    return { ok: false };
  }

  try {
    let done = null;
    if (type === 'ban') {
      if (member.bannable) { await member.ban({ reason }); done = 'BAN (Trục xuất vĩnh viễn)'; }
      else if (member.kickable) { await member.kick(reason); done = 'KICK (Fallback)'; }
      else if (member.moderatable) { await member.timeout(24 * 3600000, reason).catch(() => {}); done = 'TIMEOUT 24H (Fallback)'; }
    } else if (type === 'kick') {
      if (member.kickable) { await member.kick(reason); done = 'KICK'; }
      else if (member.moderatable) { await member.timeout(24 * 3600000, reason).catch(() => {}); done = 'TIMEOUT 24H (Fallback)'; }
    } else if (type === 'timeout') {
      if (member.moderatable) { await member.timeout(3600000, reason).catch(() => {}); done = 'TIMEOUT 1 GIỜ'; }
    }

    if (done) {
      recordPunish();
      await sendExile(g, { target: member.user, reason, action: done, actorTag, protectedCase: false });
      return { ok: true, action: done };
    }
    await sendExile(g, { target: member.user, reason, action: 'THẤT BẠI (Thiếu quyền / cấp bậc cao hơn bot)', actorTag, protectedCase: true });
    return { ok: false };
  } catch (e) { console.error('safePunish:', e.message); return { ok: false }; }
}

// ====== AUDIT LOG ======
async function findExec(g, type, targetId, withinMs = 15000, includeBot = false) {
  try {
    const logs = await g.fetchAuditLogs({ limit: 10, type });
    const now = Date.now();
    const entry = logs.entries.find(e => (!targetId || e.targetId === targetId) && (now - e.createdTimestamp) <= withinMs);
    if (!entry || !entry.executorId) return null;
    const executor = await g.members.fetch(entry.executorId).catch(() => null);
    if (!executor) return null;
    if (executor.user.bot && !includeBot) return null;
    const key = `${type}_${entry.id}`;
    if (auditCache.has(key)) return null;
    auditCache.add(key);
    if (auditCache.size > 300) auditCache.delete(auditCache.values().next().value);
    return { executor, entry };
  } catch { return null; }
}

function trackAnomaly(g, execId, evt, threshold, win = ANOM_WIN) {
  const now = Date.now();
  const key = `${g.id}:${execId}:${evt}`;
  const arr = (anomalies.get(key) || []).filter(t => now - t <= win);
  arr.push(now);
  anomalies.set(key, arr);
  if (anomalies.size > 500) anomalies.clear();
  return arr.length >= threshold;
}

async function handleAnomaly(g, exec, desc, severe = true) {
  if (!exec) return;
  if (exec.id === g.ownerId || exec.user?.bot || isProtected(exec)) {
    await sendExile(g, { target: exec.user, reason: desc, action: 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
    return;
  }
  await safePunish(g, exec, severe ? 'ban' : 'timeout', desc, 'Hệ Thống Giám Sát An Ninh');
}

// ====== TỰ CẤP QUYỀN BOT ======
async function ensureBotPerms(g) {
  try {
    const me = g.members.me;
    if (!me) return;
    const textPerms = { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, EmbedLinks: true, AttachFiles: true, ManageMessages: true, AddReactions: true, UseApplicationCommands: true };
    const voicePerms = { ViewChannel: true, Connect: true, Speak: true, MoveMembers: true, ManageChannels: true };
    const catPerms = { ...textPerms, Connect: true, Speak: true, ManageChannels: true };

    for (const ch of g.channels.cache.values()) {
      try {
        if (ch.type === ChannelType.GuildCategory) await ch.permissionOverwrites.edit(me, catPerms).catch(() => {});
        else if (ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement || ch.type === ChannelType.GuildForum) await ch.permissionOverwrites.edit(me, textPerms).catch(() => {});
        else if (ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice) await ch.permissionOverwrites.edit(me, voicePerms).catch(() => {});
      } catch {}
    }

    if (!me.permissions.has(PermissionFlagsBits.ViewAuditLog)) console.warn('⚠️ Bot thiếu quyền Xem nhật ký kiểm tra.');
    if (!me.permissions.has(PermissionFlagsBits.ManageChannels)) console.warn('⚠️ Bot thiếu quyền Quản lý kênh.');
    if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) console.warn('⚠️ Bot thiếu quyền Quản lý vai trò.');
  } catch (e) { console.error('ensureBotPerms:', e.message); }
}

async function ensureChannelPerm(ch) {
  try {
    const me = ch.guild.members.me;
    if (!me) return;
    const perms = ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice
      ? { ViewChannel: true, Connect: true, Speak: true, MoveMembers: true, ManageChannels: true }
      : { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, EmbedLinks: true, AttachFiles: true, ManageMessages: true, AddReactions: true, UseApplicationCommands: true };
    await ch.permissionOverwrites.edit(me, perms).catch(() => {});
  } catch {}
}

// ====== THỐNG KÊ KÊNH VOICE ======
async function updateStats() {
  for (const g of client.guilds.cache.values()) {
    try {
      await g.members.fetch().catch(() => {});

      const existingTotal = g.channels.cache.find(c => c.type === ChannelType.GuildVoice && c.name.startsWith('👥'));
      const existingStatus = g.channels.cache.find(c => c.type === ChannelType.GuildVoice && c.name.startsWith('🟢'));
      const existingDate = g.channels.cache.find(c => c.type === ChannelType.GuildVoice && c.name.startsWith('📅'));

      let category = existingTotal?.parent || existingStatus?.parent || existingDate?.parent;
      if (!category) category = g.channels.cache.find(c => c.type === ChannelType.GuildCategory && /THỐNG KÊ/i.test(c.name));

      const NEW_CAT = '╔═══『 🐉 BÁ KHÍ TÔNG 』═══╗';
      if (!category) category = await g.channels.create({ name: NEW_CAT, type: ChannelType.GuildCategory }).catch(() => null);
      if (!category) continue;

      const total = g.memberCount;
      const online = g.members.cache.filter(m => m.presence?.status === 'online').size;
      const offline = g.members.cache.filter(m => !m.presence || m.presence.status === 'offline').size;
      const idle = g.members.cache.filter(m => m.presence?.status === 'idle').size;

      const now = new Date(Date.now() + 7 * 3600000);
      const dd = String(now.getUTCDate()).padStart(2, '0');
      const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
      const yyyy = now.getUTCFullYear();

      const stats = [
        { prefix: '📅', name: `📅｜${dd}/${mm}/${yyyy}｜Khí Trời Hôm Nay` },
        { prefix: '👥', name: `👥｜Tổng Đệ Tử: ${total}` },
        { prefix: '🟢', name: `🟢｜Online: ${online}  ⚫｜Offline: ${offline}  🌙｜Treo: ${idle}` }
      ];

      for (const s of stats) {
        let ch = g.channels.cache.find(c => c.type === ChannelType.GuildVoice && c.name.startsWith(s.prefix));
        if (!ch) {
          await g.channels.create({
            name: s.name, type: ChannelType.GuildVoice, parent: category.id,
            permissionOverwrites: [{ id: g.roles.everyone.id, deny: [PermissionFlagsBits.Connect] }]
          }).catch(() => {});
        } else {
          if (ch.name !== s.name) await ch.setName(s.name).catch(() => {});
          if (ch.parentId !== category.id) await ch.setParent(category.id, { lockPermissions: false }).catch(() => {});
        }
      }
    } catch (e) { console.log('updateStats error:', e.message); }
  }
}

// ====== QUÉT AN NINH CHỦ ĐỘNG ======
async function proactiveSweep() {
  if (sweepBusy) return;
  sweepBusy = true;
  try {
    for (const g of client.guilds.cache.values()) {
      await ensureBotPerms(g);

      const textChs = g.channels.cache.filter(c => c.type === ChannelType.GuildText);
      for (const ch of textChs.values()) {
        const hooks = await ch.fetchWebhooks().catch(() => null);
        if (!hooks) continue;
        for (const wh of hooks.values()) {
          const oid = wh.owner?.id;
          const trusted = oid && (oid === g.ownerId || oid === client.user.id || trustedBots.has(oid));
          if (!trusted) {
            await wh.delete('Webhook lạ bị xóa').catch(() => {});
            const embed = new EmbedBuilder().setColor(0xE74C3C).setTitle('🧹 QUÉT AN NINH: XÓA WEBHOOK LẠ')
              .setDescription(`Đã xóa webhook lạ tại ${ch}.\nChủ: ${wh.owner ? wh.owner.tag : 'Không rõ'}`).setFooter({ text: vnTime() });
            await sendLog(g, embed, true);
          }
        }
      }

      for (const role of g.roles.cache.values()) {
        if (role.id === g.id || isSafeRole(role)) continue;
        if (DANGER_FLAGS.some(p => role.permissions.has(p))) {
          await removeDangerPerms(role);
          const embed = new EmbedBuilder().setColor(0xF39C12).setTitle('🧹 QUÉT AN NINH: GỠ QUYỀN NGUY HIỂM CỦA ROLE')
            .setDescription(`Role **${role.name}** có quyền nguy hiểm. Đã gỡ.`).setFooter({ text: vnTime() });
          await sendLog(g, embed, false);
        }
      }

      const everyone = g.roles.everyone;
      if (DANGER_FLAGS.some(p => everyone.permissions.has(p))) {
        await removeDangerPerms(everyone);
        const embed = new EmbedBuilder().setColor(0xF39C12).setTitle('🧹 QUÉT AN NINH: GỠ QUYỀN NGUY HIỂM CỦA @everyone')
          .setDescription('@everyone có quyền nguy hiểm. Đã gỡ.').setFooter({ text: vnTime() });
        await sendLog(g, embed, false);
      }

      for (const m of g.members.cache.values()) {
        if (isProtected(m)) continue;
        for (const role of m.roles.cache.values()) {
          if (role.id === g.id || isSafeRole(role)) continue;
          if (DANGER_FLAGS.some(p => role.permissions.has(p))) {
            await m.roles.remove(role).catch(() => {});
            const embed = new EmbedBuilder().setColor(0xE74C3C).setTitle('🧹 QUÉT AN NINH: GỠ ROLE NGUY HIỂM KHỎI THÀNH VIÊN')
              .setDescription(`Đã gỡ role **${role.name}** khỏi ${m}.`).setFooter({ text: vnTime() });
            await sendLog(g, embed, true);
          }
        }
      }
    }
  } catch (e) { console.error('proactiveSweep:', e.message); }
  finally { sweepBusy = false; }
}

// ====== LỆNH SLASH ======
const commands = [
  new SlashCommandBuilder().setName('help').setDescription('Hướng dẫn Hệ Thống Bá Khí'),
  new SlashCommandBuilder().setName('ping').setDescription('Kiểm tra tốc độ hệ thống'),
  new SlashCommandBuilder().setName('serverinfo').setDescription('Thông tin server'),
  new SlashCommandBuilder().setName('userinfo').setDescription('Thông tin thành viên').addUserOption(o => o.setName('user').setDescription('Chọn người').setRequired(false)),
  new SlashCommandBuilder().setName('homnay').setDescription('Xem ngày giờ Việt Nam hôm nay'),
  new SlashCommandBuilder().setName('setupstats').setDescription('Cập nhật ngay kênh thống kê (Admin)').setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('xem-mau').setDescription('Xem trước mẫu tin nhắn hệ thống (Tông Chủ)')
    .addStringOption(o => o.setName('loai').setDescription('Chọn mẫu').setRequired(true)
      .addChoices(
        { name: 'Chào mừng nhập môn', value: 'welcome' },
        { name: 'Phi thăng (tạm biệt)', value: 'farewell' },
        { name: 'Trục xuất (ban)', value: 'exile' }
      )),
  new SlashCommandBuilder().setName('say').setDescription('Bot nói thay (Tông Chủ)')
    .addStringOption(o => o.setName('noidung').setDescription('Nội dung').setRequired(true)),
  new SlashCommandBuilder().setName('clear').setDescription('Xóa tin nhắn (Tông Chủ)')
    .addIntegerOption(o => o.setName('soluong').setDescription('1-100').setRequired(true).setMinValue(1).setMaxValue(100)),
  new SlashCommandBuilder().setName('them-bot').setDescription('Thêm bot vào danh sách tin tưởng tạm thời (Tông Chủ)')
    .addUserOption(o => o.setName('bot').setDescription('Bot muốn tin tưởng').setRequired(true)),
  new SlashCommandBuilder().setName('tat-raid').setDescription('Tắt Raid Mode khẩn cấp (Tông Chủ)'),
  new SlashCommandBuilder().setName('debug-an-ninh').setDescription('Kiểm tra kênh/role/quyền và trạng thái Raid (Tông Chủ)'),
].map(c => c.toJSON());

// ====== READY ======
let readyLogged = false;
async function onBotReady() {
  if (readyLogged) return;
  readyLogged = true;
  console.log(`🐉 Hệ Thống Bá Khí online: ${client.user.tag}`);
  console.log(`📡 Đang phục vụ ${client.guilds.cache.size} server:`, [...client.guilds.cache.values()].map(g => `${g.name} (${g.id})`).join(', '));
  client.user.setActivity('Trấn giữ Bá Khí Tông', { type: ActivityType.Watching });

  trustedBots.add(client.user.id);
  for (const id of ALLOWED_BOTS) trustedBots.add(id);

  try {
    for (const g of client.guilds.cache.values()) {
      await g.roles.fetch().catch(() => {});
      await g.commands.set(commands).catch(() => {});
    }
    console.log('✅ Đã đăng ký lệnh Slash tại các server!');
  } catch (e) { console.error('Lỗi đăng ký lệnh:', e); }

  setTimeout(updateStats, 5000);
  setInterval(updateStats, 10 * 60 * 1000);

  setTimeout(proactiveSweep, 15000);
  setInterval(proactiveSweep, 60000);
}
client.once('ready', onBotReady);
client.once('clientReady', onBotReady);

client.on('guildCreate', async g => {
  console.log(`➕ Bot vào server mới: ${g.name} (${g.id})`);
  try {
    await g.roles.fetch().catch(() => {});
    await g.commands.set(commands).catch(() => {});
    await ensureBotPerms(g);
    setTimeout(updateStats, 5000);
  } catch (e) { console.error('guildCreate:', e); }
});

// ====== CHÀO MỪNG + AUTO ROLE TIỂU BỐI + BOT LẠ + RAID ======
client.on('guildMemberAdd', async (member) => {
  try {
    const g = member.guild;
    const now = Date.now();
    console.log(`➕ Member join: ${member.user.tag} (${member.id})`);

    if (member.user.bot) {
      if (member.id === client.user.id) return;
      if (trustedBots.has(member.id)) return;

      let res = await findExec(g, AuditLogEvent.BotAdd, member.id, 10000, true);
      if (!res) { await new Promise(r => setTimeout(r, 3000)); res = await findExec(g, AuditLogEvent.BotAdd, member.id, 15000, true); }

      if (!res || !res.executor) {
        await sendExile(g, { target: member.user, reason: 'Bot lạ vào server nhưng không xác định được người thêm. KHÔNG tự kick để tránh đá nhầm bot nhạc.', action: 'CẢNH BÁO BOT LẠ - CHỜ TÔNG CHỦ', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
        return;
      }
      if (isTongChu(res.executor)) { trustedBots.add(member.id); return; }

      await member.kick('Bot lạ không được phép').catch(() => {});
      await sendExile(g, { target: member.user, reason: `Bot lạ được thêm bởi ${res.executor.user.tag} (không phải Tông Chủ)`, action: 'KICK BOT LẠ', actorTag: 'Hệ Thống Giám Sát' });
      return;
    }

    if (now < raidUntil && member.user.createdTimestamp > now - 7 * 86400000) {
      await member.kick('Đang trong Raid Mode (tài khoản mới)').catch(() => {});
      await sendExile(g, { target: member.user, reason: 'Bị kick do Raid Mode đang bật (tài khoản mới dưới 7 ngày)', action: 'KICK (RAID MODE)', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
      return;
    }

    raidJoins = raidJoins.filter(t => now - t < RAID_WIN);
    raidJoins.push(now);
    if (raidJoins.length >= RAID_THRESHOLD && now > raidUntil) {
      raidUntil = now + RAID_MS;
      raidJoins = [];
      await sendExile(g, { target: null, reason: `>=${RAID_THRESHOLD} tài khoản vào liên tiếp trong 30 giây. Bật Raid Mode 10 phút!`, action: 'CẢNH BÁO RAID JOIN', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
    }

    await g.roles.fetch().catch(() => {});
    const role = g.roles.cache.find(r => /tiểu bối|tieu boi/i.test(r.name));
    let assigned = false;
    if (!role) {
      console.log('⚠️ Không tìm thấy role Tiểu bối trong server!');
    } else {
      const check = canAssign(g, role);
      if (check.ok) {
        try {
          await member.roles.add(role);
          assigned = true;
          console.log(`✅ Đã cấp role ${role.name} cho ${member.user.tag}`);
        } catch (err) {
          console.error(`❌ Lỗi cấp role ${role.name} cho ${member.user.tag}:`, err.message);
        }
      } else {
        console.log(`⚠️ Không cấp được role ${role.name}: ${check.reason}`);
      }
    }

    const wCh = chWelcome(g) || chBanTra(g);
    if (wCh) {
      const roleText = assigned && role ? `**${role.name}**` : 'chưa được cấp role';
      const bt = chBanTra(g);
      const intro = bt ? `<#${bt.id}>` : 'kênh bàn trà';
      const embed = new EmbedBuilder()
        .setTitle('🐉 BÁ KHÍ TÔNG NGHÊNH ĐÓN TÂN ĐỆ TỬ').setColor(0xE74C3C)
        .setDescription(`Lại thêm một tiểu bối bước chân vào **Bá Khí Tông**: ${member}!\n\nNgươi đã được ban role ${roleText}.\nHãy vào ${intro} giới thiệu bản thân để chứng minh khí phách, đừng để bản hệ thống khinh thường!`)
        .setThumbnail(member.user.displayAvatarURL())
        .setFooter({ text: 'Không tu đạo, tu khí phách — Bá Khí Tông' });
      await wCh.send({ embeds: [embed] }).catch(() => {});
    } else {
      console.log('⚠️ Không tìm thấy kênh chào mừng hoặc bàn trà!');
    }
  } catch (e) { console.error('guildMemberAdd:', e); }
});

// ====== TẠM BIỆT ======
client.on('guildMemberRemove', async (member) => {
  try {
    const g = member.guild;
    if (member.user.bot) return;

    await new Promise(r => setTimeout(r, 800));
    const kickRes = await findExec(g, AuditLogEvent.MemberKick, member.id, 15000, true);
    const banRes = await findExec(g, AuditLogEvent.MemberBanAdd, member.id, 15000, true);

    if (kickRes) {
      const exec = kickRes.executor;
      if (exec.id !== client.user.id && !isTongChu(exec)) {
        await sendExile(g, { target: member.user, reason: `Bị ${exec.user.tag} kick (Lý do: ${kickRes.entry.reason || 'Không rõ'})`, action: 'CẢNH BÁO KICK KHÔNG QUA TÔNG CHỦ', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
      }
      return;
    }
    if (banRes) {
      const exec = banRes.executor;
      if (exec.id !== client.user.id && !isTongChu(exec)) {
        await sendExile(g, { target: member.user, reason: `Bị ${exec.user.tag} ban (Lý do: ${banRes.entry.reason || 'Không rõ'})`, action: 'CẢNH BÁO BAN KHÔNG QUA TÔNG CHỦ', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
      }
      return;
    }

    const fCh = chFarewell(g);
    if (fCh) {
      const embed = new EmbedBuilder()
        .setTitle('🍂 MỘT KẺ NHỤC CHÍ PHI THĂNG (BỎ CHẠY)').setColor(0x7F8C8D)
        .setDescription(`**${member.user.tag}** vừa nhục nhã phi thăng khỏi Bá Khí Tông.\n\nKẻ không đủ khí phách thì không trụ nổi nơi này. Đi đi, đừng ngoảnh mặt lại kẻo thiên hạ chê cười!`)
        .setThumbnail(member.user.displayAvatarURL())
        .setFooter({ text: 'Bá Khí Tông — Chỉ giữ người có khí phách' });
      await fCh.send({ embeds: [embed] }).catch(() => {});
    } else {
      console.log('⚠️ Không tìm thấy kênh phi-thăng-đường!');
    }
  } catch (e) { console.error('guildMemberRemove:', e); }
});

// ====== TIN NHẮN: NGOẠI ĐẠO + LINK + SPAM TỐC ĐỘ + LẶP ======
client.on('messageCreate', async (message) => {
  if (!message.guild || message.author.bot) return;
  const member = message.member;
  if (!member) return;
  const content = message.content || '';
  const now = Date.now();

  const nd = chNgoaiDao(message.guild);
  if (nd && message.channelId === nd.id) {
    const spawn = message.attachments.size > 0 || message.embeds.length > 0 || message.stickers.size > 0 || /(https?:\/\/|discord\.gg|discord\.com\/invite)/i.test(content);
    if (spawn) {
      await message.delete().catch(() => {});
      if (isProtected(member)) {
        await sendExile(message.guild, { target: member.user, reason: 'Spawn ảnh/link tại #ngoại-đạo (Thuộc diện Trưởng Lão trở lên)', action: 'ĐÃ XÓA - CHỜ TÔNG CHỦ XỬ LÝ', actorTag: 'Hệ Thống Bá Khí', protectedCase: true });
      } else {
        await safePunish(message.guild, member, 'ban', 'Dám spawn ảnh/liên kết bẩn bửa tại Ngoại Đạo', 'Hệ Thống Bá Khí');
      }
      return;
    }
    return;
  }

  if (isProtected(member)) return;

  if (/(https?:\/\/|discord\.gg|discord\.com\/invite)/i.test(content) && !member.permissions.has(PermissionFlagsBits.ManageMessages)) {
    await message.delete().catch(() => {});
    await warnUser(member, message.channel, 'Không được gửi link/invite khi chưa được phép!');
    return;
  }

  if (message.mentions.everyone && !member.permissions.has(PermissionFlagsBits.MentionEveryone)) {
    await message.delete().catch(() => {});
    await warnUser(member, message.channel, 'Không được tag @everyone/@here!');
    return;
  }

  let isFastSpam = false;
  let spamReason = '';

  const arr = (spamMap.get(member.id) || []).filter(t => now - t < 6000);
  arr.push(now);
  spamMap.set(member.id, arr);
  if (arr.length >= 3) {
    isFastSpam = true;
    spamReason = 'Gửi tin quá nhanh (3 tin / 6 giây)';
    spamMap.set(member.id, []);
  }

  if (!isFastSpam && content.length >= 3) {
    const rec = repeatMap.get(member.id) || { content: '', ts: [] };
    const ts = rec.ts.filter(t => now - t < 15000);
    if (rec.content === content) ts.push(now);
    else { rec.content = content; ts.length = 0; ts.push(now); }
    rec.ts = ts;
    repeatMap.set(member.id, rec);
    if (repeatMap.size > 500) repeatMap.clear();
    if (ts.length >= 3) {
      isFastSpam = true;
      spamReason = 'Spam cùng 1 nội dung 3 lần liên tiếp';
      repeatMap.set(member.id, { content: '', ts: [] });
    }
  }

  if (isFastSpam) {
    await message.delete().catch(() => {});
    const warnMsg = await message.channel.send(`${member}, Mồm có điện hay sao, nói nhanh vậy!`).catch(() => null);
    if (warnMsg) setTimeout(() => warnMsg.delete().catch(() => {}), 5000);

    const embed = new EmbedBuilder().setColor(0xE67E22).setTitle('⚡ CẢNH BÁO SPAM')
      .setDescription(`**${member.user.tag}** tại ${message.channel}: ${spamReason}.\nCảnh báo: "Mồm có điện hay sao, nói nhanh vậy!"`)
      .setFooter({ text: vnTime() });
    await sendLog(message.guild, embed, false);

    const rec = warns.get(member.id) || { count: 0, first: now };
    if (now - rec.first > 60000) { rec.count = 0; rec.first = now; }
    rec.count++;
    warns.set(member.id, rec);

    if (rec.count >= 2 && member.moderatable) {
      await member.timeout(10 * 60 * 1000, 'Spam chat quá nhanh').catch(() => {});
      const tEmbed = new EmbedBuilder().setColor(0xE74C3C).setTitle('🔇 TIMEOUT DO SPAM')
        .setDescription(`**${member.user.tag}** bị cấm chat 10 phút do tái phạm spam.`).setFooter({ text: vnTime() });
      await sendLog(message.guild, tEmbed, false);
    }
    return;
  }
});

async function warnUser(member, channel, reason) {
  if (isProtected(member)) return;
  const now = Date.now();
  const rec = warns.get(member.id) || { count: 0, first: now };
  if (now - rec.first > 60000) { rec.count = 0; rec.first = now; }
  rec.count++;
  warns.set(member.id, rec);
  channel.send(`${member}, ${reason} (Cảnh báo ${rec.count}/2)`).then(m => setTimeout(() => m.delete().catch(() => {}), 5000)).catch(() => {});
  if (rec.count >= 2 && member.moderatable) { warns.delete(member.id); member.timeout(10 * 60 * 1000, reason).catch(() => {}); }
}

// ====== LOG XÓA TIN NHẮN ======
client.on('messageDelete', async (message) => {
  try {
    if (!message.guild || message.author?.id === client.user.id) return;
    await new Promise(r => setTimeout(r, 600));
    const res = await findExec(message.guild, AuditLogEvent.MessageDelete, message.author?.id, 12000, false);
    if (res && res.executor.id === client.user.id) return;

    const execText = res?.executor ? `${res.executor.user.tag} (${res.executor.id})` : 'Không xác định';
    const authorText = message.author ? `${message.author.tag} (${message.author.id})` : 'Không rõ';
    const contentText = (message.content || '[Không có nội dung / ảnh]').slice(0, 300);

    const embed = new EmbedBuilder().setColor(0x3498DB).setTitle('🗑️ TIN NHẮN BỊ XÓA')
      .setDescription(`Một tin nhắn đã bị xóa tại ${message.channel}.`)
      .addFields(
        { name: 'Tác giả tin nhắn', value: authorText, inline: true },
        { name: 'Người xóa', value: execText, inline: true },
        { name: 'Nội dung', value: contentText }
      ).setFooter({ text: vnTime() });
    await sendLog(message.guild, embed, false);
  } catch (e) { console.error('messageDelete:', e.message); }
});

client.on('messageDeleteBulk', async (messages, channel) => {
  try {
    if (!channel.guild) return;
    await new Promise(r => setTimeout(r, 600));
    const res = await findExec(channel.guild, AuditLogEvent.MessageBulkDelete, channel.id, 12000, false);
    if (res && res.executor.id === client.user.id) return;
    const execText = res?.executor ? `${res.executor.user.tag} (${res.executor.id})` : 'Không xác định';
    const embed = new EmbedBuilder().setColor(0xE67E22).setTitle('🗑️ XÓA HÀNG LOẠT TIN NHẮN')
      .setDescription(`Đã xóa **${messages.size}** tin nhắn tại ${channel}.`)
      .addFields({ name: 'Người xóa', value: execText, inline: true }).setFooter({ text: vnTime() });
    await sendLog(channel.guild, embed, false);
  } catch {}
});

// ====== VOICE: ĐỘNG PHÙ + LOG AI VÀO/RA ======
client.on('voiceStateUpdate', async (oldState, newState) => {
  try {
    const member = newState.member || oldState.member;
    const g = newState.guild || oldState.guild;
    if (!member) return;

    const isTrigger = ch => ch && /Tạo-Động-Phù|Tạo-Phòng|Tạo-Động/i.test(ch.name || '');
    const isTemp = ch => ch && tempVoices.has(ch.id);

    if (newState.channel && !member.user.bot && isTrigger(newState.channel) && !tempVoices.has(newState.channelId)) {
      const parent = newState.channel.parent;
      const room = await g.channels.create({
        name: `🔊｜Động Phù của ${member.user.username}`,
        type: ChannelType.GuildVoice,
        parent: parent ? parent.id : null,
        permissionOverwrites: [
          { id: g.roles.everyone.id, deny: [PermissionFlagsBits.Connect] },
          { id: member.id, allow: [PermissionFlagsBits.Connect, PermissionFlagsBits.ManageChannels] },
          { id: client.user.id, allow: [PermissionFlagsBits.Connect, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.MoveMembers] }
        ]
      }).catch(() => null);
      if (room) {
        tempVoices.set(room.id, member.id);
        await member.voice.setChannel(room).catch(() => {});
      }
      return;
    }

    if (oldState.channel && isTemp(oldState.channel) && oldState.channel.members.size === 0) {
      tempVoices.delete(oldState.channel.id);
      await oldState.channel.delete().catch(() => {});
      return;
    }

    if (member.user.bot) return;
    if (isTemp(oldState.channel) || isTemp(newState.channel) || isTrigger(oldState.channel) || isTrigger(newState.channel)) return;

    let desc = null;
    if (newState.channelId && oldState.channelId !== newState.channelId) {
      desc = oldState.channelId
        ? `**${member.user.tag}** chuyển từ **${oldState.channel?.name || '?'}** sang **${newState.channel?.name || '?'}**`
        : `**${member.user.tag}** vào phòng **${newState.channel?.name || '?'}**`;
    } else if (!newState.channelId && oldState.channelId) {
      desc = `**${member.user.tag}** rời phòng **${oldState.channel?.name || '?'}**`;
    }
    if (!desc) return;
    const embed = new EmbedBuilder().setColor(0x1ABC9C).setTitle('🔊 HOẠT ĐỘNG VOICE').setDescription(desc).setFooter({ text: vnTime() });
    await sendLog(g, embed, false);
  } catch (e) { console.error('voiceStateUpdate:', e.message); }
});

// ====== LOG CẤP / THÁO ROLE + CHẶN CẤP ROLE CAO ======
client.on('guildMemberUpdate', async (oldM, newM) => {
  try {
    const added = newM.roles.cache.filter(r => !oldM.roles.cache.has(r.id));
    const removed = oldM.roles.cache.filter(r => !newM.roles.cache.has(r.id));
    if (!added.size && !removed.size) return;

    await new Promise(r => setTimeout(r, 600));
    const res = await findExec(newM.guild, AuditLogEvent.MemberRoleUpdate, newM.id, 12000, false);
    const exec = res?.executor;
    if (exec && exec.id === client.user.id) return;

    const dangerAdded = added.some(r => DANGER_FLAGS.some(p => r.permissions.has(p)) || /trưởng lão|hộ pháp|chấp pháp|tông chủ/i.test(r.name));
    if (dangerAdded && (!exec || !isTongChu(exec))) {
      for (const r of added.values()) {
        if (DANGER_FLAGS.some(p => r.permissions.has(p)) || /trưởng lão|hộ pháp|chấp pháp|tông chủ/i.test(r.name)) {
          await newM.roles.remove(r).catch(() => {});
        }
      }
      await sendExile(newM.guild, {
        target: exec?.user || newM.user,
        reason: `Cố cấp role cao (${added.map(r => r.name).join(', ')}) cho ${newM.user.tag} trái phép`,
        action: exec && isProtected(exec) ? 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)' : 'GỠ ROLE + XỬ LÝ',
        actorTag: 'Hệ Thống Giám Sát',
        protectedCase: exec ? isProtected(exec) : true
      });
      if (exec && !isProtected(exec)) await safePunish(newM.guild, exec, 'kick', `Cấp role cao trái phép cho ${newM.user.tag}`, 'Hệ Thống Giám Sát');
      return;
    }

    const execText = exec ? `${exec.user.tag} (${exec.id})` : 'Không xác định';
    const lines = [];
    if (added.size) lines.push(`➕ Cấp: ${added.map(r => `**${r.name}**`).join(', ')}`);
    if (removed.size) lines.push(`➖ Tháo: ${removed.map(r => `**${r.name}**`).join(', ')}`);
    const embed = new EmbedBuilder().setColor(removed.size ? 0xE67E22 : 0x2ECC71).setTitle('🎭 THAY ĐỔI VAI TRÒ THÀNH VIÊN')
      .setDescription(`Thành viên: ${newM}\nNgười thực hiện: ${execText}`)
      .addFields({ name: 'Chi tiết', value: lines.join('\n').slice(0, 1024) })
      .setFooter({ text: vnTime() });
    await sendLog(newM.guild, embed, false);
  } catch {}
});

// ====== CHỐNG NUKE / BAN / KÊNH / ROLE / WEBHOOK ======
client.on('guildBanAdd', async (ban) => {
  try {
    const g = ban.guild;
    await new Promise(r => setTimeout(r, 500));
    const res = await findExec(g, AuditLogEvent.MemberBanAdd, ban.user.id, 12000, false);
    if (!res) return;
    const exec = res.executor;
    if (exec.id === client.user.id || isTongChu(exec)) return;
    if (trackAnomaly(g, exec.id, 'ban', 2)) await handleAnomaly(g, exec, `Ban liên tiếp nhiều người (nạn nhân gần nhất: ${ban.user.tag})`, true);
    else await sendExile(g, { target: ban.user, reason: `Bị ${exec.user.tag} ban (Lý do: ${res.entry.reason || 'Không rõ'})`, action: 'CẢNH BÁO BAN KHÔNG QUA TÔNG CHỦ', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
  } catch {}
});

client.on('channelDelete', async (channel) => {
  if (!channel.guild) return;
  await new Promise(r => setTimeout(r, 500));
  const res = await findExec(channel.guild, AuditLogEvent.ChannelDelete, channel.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;
  if (isProtected(exec)) { await sendExile(channel.guild, { target: exec.user, reason: `Xóa kênh ${channel.name}`, action: 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)', actorTag: 'Hệ Thống Giám Sát', protectedCase: true }); return; }
  if (trackAnomaly(channel.guild, exec.id, 'channelDelete', 2)) await handleAnomaly(channel.guild, exec, `Xóa liên tiếp nhiều kênh (gần nhất: ${channel.name})`, true);
  else await sendExile(channel.guild, { target: exec.user, reason: `Xóa kênh ${channel.name} trái phép`, action: 'CẢNH BÁO XÓA KÊNH - CHỜ TÔNG CHỦ', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
});

client.on('channelCreate', async (channel) => {
  if (!channel.guild) return;
  await ensureChannelPerm(channel);
  await new Promise(r => setTimeout(r, 500));
  const res = await findExec(channel.guild, AuditLogEvent.ChannelCreate, channel.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;
  if (trackAnomaly(channel.guild, exec.id, 'channelCreate', 4)) await handleAnomaly(channel.guild, exec, 'Tạo kênh hàng loạt bất thường', false);
});

client.on('roleDelete', async (role) => {
  await new Promise(r => setTimeout(r, 500));
  const res = await findExec(role.guild, AuditLogEvent.RoleDelete, role.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;
  if (isProtected(exec)) { await sendExile(role.guild, { target: exec.user, reason: `Xóa role ${role.name}`, action: 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)', actorTag: 'Hệ Thống Giám Sát', protectedCase: true }); return; }
  if (trackAnomaly(role.guild, exec.id, 'roleDelete', 2)) await handleAnomaly(role.guild, exec, `Xóa liên tiếp nhiều role (gần nhất: ${role.name})`, true);
  else await sendExile(role.guild, { target: exec.user, reason: `Xóa role ${role.name} trái phép`, action: 'CẢNH BÁO PHÁ ROLE - CHỜ TÔNG CHỦ', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
});

client.on('roleCreate', async (role) => {
  await new Promise(r => setTimeout(r, 500));
  const res = await findExec(role.guild, AuditLogEvent.RoleCreate, role.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;
  if (trackAnomaly(role.guild, exec.id, 'roleCreate', 3)) await handleAnomaly(role.guild, exec, 'Tạo role hàng loạt bất thường', false);
});

client.on('roleUpdate', async (oldR, newR) => {
  const becameDanger = DANGER_FLAGS.some(p => !oldR.permissions.has(p) && newR.permissions.has(p));
  if (!becameDanger) return;
  await new Promise(r => setTimeout(r, 500));
  const res = await findExec(newR.guild, AuditLogEvent.RoleUpdate, newR.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;

  const safe = oldR.permissions.toArray().filter(p => !DANGER_NAMES.includes(p));
  await newR.setPermissions(safe).catch(() => {});
  await sendExile(newR.guild, {
    target: exec.user,
    reason: `Cố nâng quyền nguy hiểm cho role **${newR.name}** — Đã tự động hoàn tác!`,
    action: isProtected(exec) ? 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)' : 'CHẶN NÂNG QUYỀN + XỬ LÝ',
    actorTag: 'Hệ Thống Giám Sát',
    protectedCase: isProtected(exec)
  });
  if (!isProtected(exec)) await safePunish(newR.guild, exec, 'ban', `Cố nâng quyền nguy hiểm cho role ${newR.name}`, 'Hệ Thống Giám Sát');
});

client.on('webhooksUpdate', async (channel) => {
  try {
    const g = channel.guild;
    await new Promise(r => setTimeout(r, 800));
    const res = await findExec(g, AuditLogEvent.WebhookCreate, null, 12000, false);
    if (!res) return;
    const exec = res.executor;
    if (exec.id === client.user.id || isTongChu(exec)) return;
    await sendExile(g, { target: exec.user, reason: `Tạo/cập nhật webhook trái phép tại ${channel}`, action: isProtected(exec) ? 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)' : 'XÓA WEBHOOK + XỬ LÝ', actorTag: 'Hệ Thống Giám Sát', protectedCase: isProtected(exec) });
    if (!isProtected(exec)) {
      const hooks = await channel.fetchWebhooks().catch(() => null);
      if (hooks) for (const wh of hooks.values()) if (wh.owner?.id === exec.id) await wh.delete('Webhook trái phép').catch(() => {});
      await safePunish(g, exec, 'kick', 'Tạo webhook trái phép', 'Hệ Thống Giám Sát');
    }
  } catch {}
});

// ====== LỆNH SLASH ======
client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  const cmd = interaction.commandName;
  const tongChu = isTongChu(interaction.member);

  if (cmd === 'help') {
    const embed = new EmbedBuilder()
      .setTitle('🐉 HỆ THỐNG BÁ KHÍ — HƯỚNG DẪN')
      .setColor(0xE74C3C)
      .setDescription('Hệ Thống Bá Khí — canh gác & phòng thủ 24/7.')
      .addFields(
        { name: 'Phòng thủ', value: 'Chống spam tốc độ/lặp, ngoại đạo, nuke kênh/role/quyền, webhook lạ.' },
        { name: 'Động Phù', value: 'Vào kênh có chữ `Tạo-Động-Phù` để bot tạo phòng voice riêng.' },
        { name: 'Thống kê', value: 'Tự cập nhật `📅 ngày`, `👥 Tổng Đệ Tử`, `🟢 Online/Offline/Treo` mỗi 10 phút. Có thể ép bằng `/setupstats`.' },
        { name: 'Gỡ rối', value: '`/tat-raid` tắt Raid Mode khẩn cấp; `/debug-an-ninh` kiểm tra kênh/role/quyền.' }
      );
    return interaction.reply({ embeds: [embed], ephemeral: true });
  }

  if (cmd === 'ping') return interaction.reply(`🏓 Pong! Độ trễ: **${client.ws.ping}ms**`);

  if (cmd === 'serverinfo') {
    const g = interaction.guild;
    const embed = new EmbedBuilder().setTitle(`🏯 ${g.name}`).setColor(0xE74C3C).setThumbnail(g.iconURL())
      .addFields(
        { name: 'Thành viên', value: `${g.memberCount}`, inline: true },
        { name: 'Chủ server', value: `<@${g.ownerId}>`, inline: true },
        { name: 'Ngày lập', value: g.createdAt.toLocaleDateString('vi-VN'), inline: true }
      );
    return interaction.reply({ embeds: [embed] });
  }

  if (cmd === 'userinfo') {
    const target = interaction.options.getUser('user') || interaction.user;
    const member = await interaction.guild.members.fetch(target.id).catch(() => null);
    if (!member) return interaction.reply({ content: 'Không tìm thấy người này.', ephemeral: true });
    const embed = new EmbedBuilder().setTitle(`📜 Hồ Sơ: ${target.username}`).setColor(0xE74C3C).setThumbnail(target.displayAvatarURL())
      .addFields(
        { name: 'Tên hiển thị', value: `${member.displayName}`, inline: true },
        { name: 'Tham gia', value: member.joinedAt ? member.joinedAt.toLocaleDateString('vi-VN') : 'Không rõ', inline: true }
      );
    return interaction.reply({ embeds: [embed] });
  }

  if (cmd === 'homnay') {
    const now = new Date(Date.now() + 7 * 3600000);
    const days = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
    const embed = new EmbedBuilder().setTitle('📅 Khí Trời Hôm Nay').setColor(0xE74C3C)
      .setDescription(`**${days[now.getUTCDay()]}**, **${String(now.getUTCDate()).padStart(2, '0')}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${now.getUTCFullYear()}**\nGiờ VN: **${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}**`);
    return interaction.reply({ embeds: [embed] });
  }

  if (cmd === 'setupstats') {
    await interaction.deferReply({ ephemeral: true });
    await updateStats();
    return interaction.editReply('✅ Đã cập nhật xong kênh thống kê.');
  }

  if (cmd === 'xem-mau') {
    if (!tongChu) return interaction.reply({ content: '🩸 Chỉ Tông Chủ mới được xem mẫu!', ephemeral: true });
    const loai = interaction.options.getString('loai');
    const u = interaction.user;
    let embed;

    if (loai === 'welcome') {
      embed = new EmbedBuilder().setTitle('🐉 BÁ KHÍ TÔNG NGHÊNH ĐÓN TÂN ĐỆ TỬ').setColor(0xE74C3C)
        .setDescription(`Lại thêm một tiểu bối bước chân vào **Bá Khí Tông**: ${u}!\n\nNgươi đã được ban role **Tiểu bối**.\nHãy vào kênh bàn trà giới thiệu bản thân để chứng minh khí phách, đừng để bản hệ thống khinh thường!`)
        .setThumbnail(u.displayAvatarURL()).setFooter({ text: 'Không tu đạo, tu khí phách — Bá Khí Tông' });
    } else if (loai === 'farewell') {
      embed = new EmbedBuilder().setTitle('🍂 MỘT KẺ NHỤC CHÍ PHI THĂNG (BỎ CHẠY)').setColor(0x7F8C8D)
        .setDescription(`**${u.tag}** vừa nhục nhã phi thăng khỏi Bá Khí Tông.\n\nKẻ không đủ khí phách thì không trụ nổi nơi này. Đi đi, đừng ngoảnh mặt lại kẻo thiên hạ chê cười!`)
        .setThumbnail(u.displayAvatarURL()).setFooter({ text: 'Bá Khí Tông — Chỉ giữ người có khí phách' });
    } else {
      embed = new EmbedBuilder().setColor(0xE74C3C).setTitle('🚫 THIÊN ĐẠO TRỤC XUẤT')
        .setDescription(`Thiên đạo lẫn cả toàn tông đã thấy sự bẩn bửa, súc sinh của bạn.\n\n**Kẻ phạm tội:** ${u.tag} (${u.id})\n**Tội trạng:** Spawn ảnh bẩn tại Ngoại Đạo\n\nBạn đã bị trời đất phế căn cơ, tước bỏ mọi tư cách đệ tử Bá Khí Tông và **CÚT ĐI**!`)
        .addFields(
          { name: 'Hình phạt', value: 'BAN (Trục xuất vĩnh viễn)', inline: true },
          { name: 'Người thực thi', value: 'Hệ Thống Bá Khí', inline: true }
        ).setTimestamp().setFooter({ text: `Mẫu xem trước • ${vnTime()}` });
    }
    return interaction.reply({ embeds: [embed], ephemeral: true });
  }

  if (cmd === 'say') {
    if (!tongChu) return interaction.reply({ content: '🩸 Chỉ Tông Chủ mới được dùng /say!', ephemeral: true });
    const nd = interaction.options.getString('noidung');
    await interaction.channel.send(nd).catch(() => {});
    return interaction.reply({ content: '✅ Đã gửi.', ephemeral: true });
  }

  if (cmd === 'clear') {
    if (!tongChu) return interaction.reply({ content: '🩸 Chỉ Tông Chủ mới được dùng /clear!', ephemeral: true });
    const n = interaction.options.getInteger('soluong');
    await interaction.channel.bulkDelete(n, true).catch(() => {});
    return interaction.reply({ content: `🧹 Đã dọn ${n} tin nhắn!`, ephemeral: true });
  }

  if (cmd === 'them-bot') {
    if (!tongChu) return interaction.reply({ content: '🩸 Chỉ Tông Chủ mới được thêm bot tin tưởng!', ephemeral: true });
    const botUser = interaction.options.getUser('bot');
    if (!botUser.bot) return interaction.reply({ content: '❌ Người này không phải bot.', ephemeral: true });
    trustedBots.add(botUser.id);
    return interaction.reply({ content: `✅ Đã thêm bot **${botUser.tag}** vào danh sách tin tưởng (tạm thời). Để lưu vĩnh viễn, thêm ID \`${botUser.id}\` vào biến \`ALLOWED_BOTS\` trên Render.`, ephemeral: true });
  }

  if (cmd === 'tat-raid') {
    if (!tongChu) return interaction.reply({ content: '🩸 Chỉ Tông Chủ mới được tắt Raid Mode!', ephemeral: true });
    raidUntil = 0;
    raidJoins = [];
    return interaction.reply({ content: '✅ Đã tắt Raid Mode và xóa bộ đếm. Mời acc phụ vào lại để test.', ephemeral: true });
  }

  if (cmd === 'debug-an-ninh') {
    if (!tongChu) return interaction.reply({ content: '🩸 Chỉ Tông Chủ mới được xem debug!', ephemeral: true });
    const g = interaction.guild;
    await g.roles.fetch().catch(() => {});
    const role = g.roles.cache.find(r => /tiểu bối|tieu boi/i.test(r.name));
    const check = role ? canAssign(g, role) : { ok: false, reason: 'Không tìm thấy role Tiểu bối' };
    const now = Date.now();
    const raidLeft = raidUntil > now ? Math.ceil((raidUntil - now) / 60000) : 0;

    const embed = new EmbedBuilder().setColor(0x3498DB).setTitle('🔎 DEBUG AN NINH')
      .addFields(
        { name: 'Kênh chào mừng', value: chWelcome(g) ? `<#${chWelcome(g).id}>` : '❌ Không tìm thấy', inline: true },
        { name: 'Kênh tạm biệt', value: chFarewell(g) ? `<#${chFarewell(g).id}>` : '❌ Không tìm thấy', inline: true },
        { name: 'Kênh ngoại đạo', value: chNgoaiDao(g) ? `<#${chNgoaiDao(g).id}>` : '❌ Không tìm thấy', inline: true },
        { name: 'Kênh nhật ký', value: chLog(g) ? `<#${chLog(g).id}>` : '❌ Không tìm thấy', inline: true },
        { name: 'Role Tiểu bối', value: role ? `${role.name} (pos ${role.position})` : '❌ Không tìm thấy', inline: true },
        { name: 'Bot cao nhất', value: g.members.me ? `${g.members.me.roles.highest.name} (pos ${g.members.me.roles.highest.position})` : '?', inline: true },
        { name: 'Cấp role được?', value: check.ok ? '✅ OK' : `❌ ${check.reason}`, inline: true },
        { name: 'Raid Mode', value: raidLeft > 0 ? `🛑 Đang bật, còn ${raidLeft} phút` : '✅ Tắt', inline: true }
      );
    return interaction.reply({ embeds: [embed], ephemeral: true });
  }
});

// ====== ĐĂNG NHẬP DISCORD CÓ TIMEOUT + RETRY ======
let loggingIn = false;
async function loginWithRetry() {
  if (loggingIn) return;
  loggingIn = true;

  const token = (process.env.TOKEN || '').trim().replace(/^Bot\s+/i, '').replace(/^["']|["']$/g, '');
  if (!token) {
    console.error('❌ THIẾU BIẾN TOKEN TRÊN RENDER! Hãy thêm TOKEN vào Environment Variables.');
    loggingIn = false;
    return;
  }

  console.log(`🔑 Đã tìm thấy TOKEN (độ dài ${token.length}), đang đăng nhập Discord...`);

  try {
    await Promise.race([
      client.login(token),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout 45 giây khi kết nối Discord Gateway')), 45000))
    ]);
    console.log('✅ Đăng nhập Discord thành công!');
    loggingIn = false;
  } catch (err) {
    console.error('❌ LỖI ĐĂNG NHẬP DISCORD:', err.message);
    loggingIn = false;
    setTimeout(loginWithRetry, 15000);
  }
}

loginWithRetry();
