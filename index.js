const {
  Client, GatewayIntentBits, EmbedBuilder,
  ChannelType, PermissionFlagsBits, AuditLogEvent
} = require('discord.js');
const express = require('express');

// ====== WEB KEEP-ALIVE ======
const app = express();
app.get('/', (req, res) => res.send('🐉 Hệ Thống Bá Khí đang trấn giữ 24/7!'));
app.listen(process.env.PORT || 3000, () => console.log('Web keep-alive đã chạy'));

// ====== CHỐNG CRASH ======
process.on('unhandledRejection', err => console.error('⚠️ UnhandledRejection:', err));
process.on('uncaughtException', err => console.error('⚠️ UncaughtException:', err));

// ====== CẤU HÌNH ======
const MAX_AUTO_PUNISH_PER_MIN = 3;
const AUTO_LOCK_MS = 10 * 60 * 1000;
const RAID_WINDOW_MS = 30 * 1000;
const RAID_MODE_MS = 10 * 60 * 1000;
const ANOMALY_WINDOW_MS = 10 * 1000;

const ALLOWED_BOTS = (process.env.ALLOWED_BOTS || '').split(',').map(s => s.trim()).filter(Boolean);
const SAFE_ROLE_KEYWORDS = (process.env.SAFE_ROLES || 'tông chủ,tạp vụ nha đầu ngốc').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

// ====== BOT ======
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildWebhooks,
    GatewayIntentBits.GuildModeration
  ]
});

// ====== TRẠNG THÁI ======
const trustedBots = new Set();
const recentAuditCache = new Set();
const anomalyTracker = new Map();
const spamMap = new Map();
const warnMap = new Map();

let autoPunishTimes = [];
let defenseLockedUntil = 0;
let raidJoins = [];
let raidModeUntil = 0;
let sweepRunning = false;

// ====== TIỆN ÍCH ======
function vnTime(date = new Date()) {
  const d = new Date(date.getTime() + 7 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} - ${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
}

function findTextChannel(guild, regex) {
  return guild?.channels?.cache?.find(c => c.type === ChannelType.GuildText && regex.test(c.name));
}

const getExileChannel = g => findTextChannel(g, /trục[- ]?xuất|truc[- ]?xuat/i);
const getWelcomeChannel = g => findTextChannel(g, /bái[- ]?sư|bai[- ]?su|chào[- ]?mừng|welcome/i);
const getFarewellChannel = g => findTextChannel(g, /phi[- ]?thăng|phi[- ]?thang|tạm[- ]?biệt|goodbye/i);
const getBanTraChannel = g => findTextChannel(g, /bàn[- ]?trà|ban[- ]?tra/i);
const getNgoaiDaoChannel = g => findTextChannel(g, /ngoại[- ]?đạo|ngoai[- ]?dao/i);
const getLogChannel = g => findTextChannel(g, /nhật[- ]?kí|nhật[- ]?ký|nhat[- ]?ky|audit[- ]?log/i);

// ====== ROLE & BẢO VỆ ======
function getTruongLaoPos(guild) {
  const r = guild.roles.cache.find(role => /trưởng lão|truong lao/i.test(role.name));
  return r ? r.position : null;
}

function isTongChu(member) {
  if (!member) return false;
  if (member.id === member.guild.ownerId) return true;
  return member.roles.cache.some(r => /tông chủ|tong chu|phó tông chủ/i.test(r.name));
}

function isProtectedMember(member) {
  if (!member) return true;
  if (member.id === member.guild.ownerId) return true;
  if (member.user?.bot) return true;
  if (isTongChu(member)) return true;
  if (member.roles.cache.some(r => /trưởng lão|phó tông chủ|tông chủ|truong lao/i.test(r.name))) return true;
  const tlPos = getTruongLaoPos(member.guild);
  if (tlPos !== null && member.roles.highest.position >= tlPos) return true;
  return false;
}

function canAssignRole(guild, role) {
  if (!role || role.managed) return { ok: false, reason: 'Role không hợp lệ hoặc tích hợp.' };
  const me = guild.members.me;
  if (!me) return { ok: false, reason: 'Bot không ở trong server.' };
  if (role.position >= me.roles.highest.position) return { ok: false, reason: `Role ${role.name} nằm ngang hoặc trên role cao nhất của bot.` };
  return { ok: true };
}

function isSafeRole(role) {
  if (!role) return false;
  const lower = role.name.toLowerCase();
  if (SAFE_ROLE_KEYWORDS.some(k => lower.includes(k))) return true;
  if (role.managed && role.tags?.botId && trustedBots.has(role.tags.botId)) return true;
  return false;
}

const DANGEROUS_PERM_NAMES = ['Administrator','ManageGuild','ManageRoles','ManageChannels','BanMembers','KickMembers'];
const DANGEROUS_PERM_FLAGS = [
  PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.BanMembers, PermissionFlagsBits.KickMembers
];

async function removeDangerousPermissions(role) {
  try {
    const safe = role.permissions.toArray().filter(p => !DANGEROUS_PERM_NAMES.includes(p));
    await role.setPermissions(safe);
    return true;
  } catch (e) { console.error('Lỗi gỡ quyền nguy hiểm role:', e.message); return false; }
}

// ====== CIRCUIT BREAKER ======
function canAutoPunish() {
  const now = Date.now();
  if (now < defenseLockedUntil) return false;
  autoPunishTimes = autoPunishTimes.filter(t => now - t < 60 * 1000);
  return autoPunishTimes.length < MAX_AUTO_PUNISH_PER_MIN;
}
function recordAutoPunish() {
  const now = Date.now();
  autoPunishTimes.push(now);
  if (autoPunishTimes.length >= MAX_AUTO_PUNISH_PER_MIN) {
    defenseLockedUntil = now + AUTO_LOCK_MS;
    console.log('🛑 KÍCH HOẠT KHÓA AN TOÀN PHÒNG THỦ 10 PHÚT!');
  }
}

// ====== GỬI LOG ======
async function sendLog(guild, embed, pingOwner = false) {
  try {
    const ch = getLogChannel(guild) || getExileChannel(guild);
    if (!ch) { console.warn('⚠️ Không tìm thấy kênh nhật ký / trục xuất để gửi log.'); return false; }
    const payload = { embeds: [embed] };
    if (pingOwner && guild.ownerId) payload.content = `<@${guild.ownerId}>`;
    await ch.send(payload);
    return true;
  } catch (e) { console.error('❌ Lỗi gửi log (kiểm tra quyền bot ở kênh nhật ký):', e.message); return false; }
}

async function sendExileReport(guild, { title, target, reason, action = 'TRỤC XUẤT', actorTag = 'Hệ Thống Bá Khí', protectedCase = false }) {
  try {
    const targetText = target ? `${target.tag || target.username || target.id} (${target.id})` : 'Không xác định';
    const finalTitle = title || (protectedCase ? '⚠️ CẢNH BÁO AN NINH — CHỜ TÔNG CHỦ' : '🚫 THIÊN ĐẠO TRỤC XUẤT');
    const embed = new EmbedBuilder().setColor(protectedCase ? 0xF39C12 : 0xE74C3C).setTitle(finalTitle).setTimestamp();
    if (protectedCase) {
      embed.setDescription(`⚠️ **Phát hiện bất thường nhưng đối tượng thuộc diện bảo vệ (Trưởng Lão trở lên / Tông Chủ / Bot).**\nHệ thống **KHÔNG tự động xử lý** để tránh sai sót. Kính trình Tông Chủ xem xét!\n\n**Đối tượng:** ${targetText}\n**Dấu hiệu:** ${reason}`);
    } else {
      embed.setDescription(`Thiên đạo lẫn cả toàn tông đã thấy sự bẩn bửa, súc sinh của bạn.\n\n**Kẻ phạm tội:** ${targetText}\n**Tội trạng:** ${reason}\n\nBạn đã bị trời đất phế căn cơ, tước bỏ mọi tư cách đệ tử Bá Khí Tông và **CÚT ĐI**! Đừng bao giờ ngoảnh mặt lại nơi này!`);
    }
    embed.addFields(
      { name: 'Hình phạt', value: action, inline: true },
      { name: 'Người thực thi', value: actorTag, inline: true },
      { name: 'Thời gian', value: vnTime(), inline: true }
    );
    await sendLog(guild, embed, protectedCase);
  } catch (e) { console.error('Lỗi sendExileReport:', e.message); }
}

// ====== XỬ LÝ AN TOÀN ======
async function safePunishMember(guild, member, actionType, reason, actorTag = 'Hệ Thống Bá Khí') {
  if (!member) return { ok: false, reason: 'Không tìm thấy thành viên.' };
  if (member.id === guild.ownerId || member.id === client.user.id || member.user.bot) {
    await sendExileReport(guild, { target: member.user, reason, action: 'KHÔNG XỬ LÝ (ĐỐI TƯỢNG BẢO VỆ)', actorTag, protectedCase: true });
    return { ok: false, reason: 'protected' };
  }
  if (isProtectedMember(member)) {
    await sendExileReport(guild, { target: member.user, reason, action: 'KHÔNG TỰ ĐỘNG XỬ LÝ (ROLE TRƯỞNG LÃO TRỞ LÊN)', actorTag, protectedCase: true });
    return { ok: false, reason: 'protected_role' };
  }
  if (!canAutoPunish()) {
    await sendExileReport(guild, { target: member.user, reason: `${reason} (Bị khóa do hệ thống đã xử lý quá nhiều trong 1 phút)`, action: 'TẠM KHÓA TỰ ĐỘNG - CHỜ TÔNG CHỦ', actorTag, protectedCase: true });
    return { ok: false, reason: 'circuit_breaker' };
  }
  try {
    let doneAction = null;
    if (actionType === 'ban') {
      if (member.bannable) { await member.ban({ reason }); doneAction = 'BAN (Trục xuất vĩnh viễn)'; }
      else if (member.kickable) { await member.kick(reason); doneAction = 'KICK (Fallback)'; }
      else if (member.moderatable) { await member.timeout(24 * 3600 * 1000, reason).catch(() => {}); doneAction = 'TIMEOUT 24H (Fallback)'; }
    } else if (actionType === 'kick') {
      if (member.kickable) { await member.kick(reason); doneAction = 'KICK'; }
      else if (member.moderatable) { await member.timeout(24 * 3600 * 1000, reason).catch(() => {}); doneAction = 'TIMEOUT 24H (Fallback)'; }
    } else if (actionType === 'timeout') {
      if (member.moderatable) { await member.timeout(3600 * 1000, reason).catch(() => {}); doneAction = 'TIMEOUT 1 GIỜ'; }
    }
    if (doneAction) {
      recordAutoPunish();
      await sendExileReport(guild, { target: member.user, reason, action: doneAction, actorTag, protectedCase: false });
      return { ok: true, action: doneAction };
    }
    await sendExileReport(guild, { target: member.user, reason, action: 'THẤT BẠI (Thiếu quyền hoặc cấp bậc cao hơn bot)', actorTag, protectedCase: true });
    return { ok: false, reason: 'unactionable' };
  } catch (e) { console.error('safePunishMember error:', e.message); return { ok: false, reason: e.message }; }
}

// ====== AUDIT LOG ======
async function findAuditExecutor(guild, type, targetId, withinMs = 12000, includeBot = false) {
  try {
    const logs = await guild.fetchAuditLogs({ limit: 10, type });
    const now = Date.now();
    const entry = logs.entries.find(e => (!targetId || e.targetId === targetId) && (now - e.createdTimestamp) <= withinMs);
    if (!entry || !entry.executorId) return null;
    const executor = await guild.members.fetch(entry.executorId).catch(() => null);
    if (!executor) return null;
    if (executor.user.bot && !includeBot) return null;
    const key = `${type}_${entry.id}`;
    if (recentAuditCache.has(key)) return null;
    recentAuditCache.add(key);
    if (recentAuditCache.size > 300) recentAuditCache.delete(recentAuditCache.values().next().value);
    return { executor, entry };
  } catch { return null; }
}

// ====== TRACK BẤT THƯỜNG ======
function trackAnomaly(guild, executorId, eventKey, threshold, windowMs = ANOMALY_WINDOW_MS) {
  const now = Date.now();
  const key = `${guild.id}:${executorId}:${eventKey}`;
  const arr = (anomalyTracker.get(key) || []).filter(t => now - t <= windowMs);
  arr.push(now);
  anomalyTracker.set(key, arr);
  if (anomalyTracker.size > 500) anomalyTracker.clear();
  return arr.length >= threshold;
}
async function handleAnomaly(guild, executor, description, severe = true) {
  if (!executor) return;
  if (executor.id === guild.ownerId || executor.user?.bot || isProtectedMember(executor)) {
    await sendExileReport(guild, { target: executor.user, reason: description, action: 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
    return;
  }
  await safePunishMember(guild, executor, severe ? 'ban' : 'timeout', description, 'Hệ Thống Giám Sát An Ninh');
}

// ====== TỰ CẤP QUYỀN CHO BOT Ở TẤT CẢ KÊNH ======
async function ensureBotPermissions(guild) {
  try {
    const me = guild.members.me;
    if (!me) return;
    const botRole = me.roles.botRole || me.roles.highest;

    const textPerms = {
      ViewChannel: true, SendMessages: true, ReadMessageHistory: true,
      EmbedLinks: true, AttachFiles: true, ManageMessages: true,
      AddReactions: true, UseApplicationCommands: true
    };
    const voicePerms = {
      ViewChannel: true, Connect: true, Speak: true,
      MoveMembers: true, ManageChannels: true
    };
    const categoryPerms = {
      ViewChannel: true, SendMessages: true, ReadMessageHistory: true,
      EmbedLinks: true, AttachFiles: true, ManageMessages: true,
      Connect: true, Speak: true, ManageChannels: true
    };

    for (const ch of guild.channels.cache.values()) {
      try {
        if (ch.type === ChannelType.GuildCategory) {
          await ch.permissionOverwrites.edit(me, categoryPerms).catch(() => {});
        } else if (ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement || ch.type === ChannelType.GuildForum) {
          await ch.permissionOverwrites.edit(me, textPerms).catch(() => {});
        } else if (ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice) {
          await ch.permissionOverwrites.edit(me, voicePerms).catch(() => {});
        }
      } catch {}
    }

    if (!me.permissions.has(PermissionFlagsBits.ViewAuditLog)) {
      console.warn('⚠️ Bot thiếu quyền View Audit Log (Xem nhật ký kiểm tra) — không thể đọc ai đã làm gì.');
    }
    if (!me.permissions.has(PermissionFlagsBits.ManageChannels)) {
      console.warn('⚠️ Bot thiếu quyền Manage Channels (Quản lý kênh) — không thể tự cấp quyền ở kênh mới hoặc tạo Động Phù.');
    }
  } catch (e) { console.error('Lỗi ensureBotPermissions:', e.message); }
}

async function ensureBotPermissionsForChannel(channel) {
  try {
    const guild = channel.guild;
    const me = guild.members.me;
    if (!me) return;

    const perms = channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice
      ? { ViewChannel: true, Connect: true, Speak: true, MoveMembers: true, ManageChannels: true }
      : { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, EmbedLinks: true, AttachFiles: true, ManageMessages: true, AddReactions: true, UseApplicationCommands: true };

    await channel.permissionOverwrites.edit(me, perms).catch(() => {});
  } catch {}
}

// ====== QUÉT AN NINH CHỦ ĐỘNG ======
async function proactiveSweep() {
  if (sweepRunning) return;
  sweepRunning = true;
  try {
    for (const guild of client.guilds.cache.values()) {
      await ensureBotPermissions(guild);

      // 1. Webhook lạ
      const textChannels = guild.channels.cache.filter(c => c.type === ChannelType.GuildText);
      for (const ch of textChannels.values()) {
        const hooks = await ch.fetchWebhooks().catch(() => null);
        if (!hooks) continue;
        for (const wh of hooks.values()) {
          const ownerId = wh.owner?.id;
          const trusted = ownerId && (ownerId === guild.ownerId || ownerId === client.user.id || trustedBots.has(ownerId));
          if (!trusted) {
            await wh.delete('Webhook lạ bị hệ thống an ninh xóa').catch(() => {});
            const embed = new EmbedBuilder().setColor(0xE74C3C).setTitle('🧹 QUÉT AN NINH: XÓA WEBHOOK LẠ')
              .setDescription(`Đã xóa webhook lạ tại kênh ${ch}.\nChủ webhook: ${wh.owner ? wh.owner.tag : 'Không xác định'}`)
              .setFooter({ text: vnTime() });
            await sendLog(guild, embed, true);
          }
        }
      }

      // 2. Bot lạ
      for (const m of guild.members.cache.values()) {
        if (!m.user.bot) continue;
        if (m.id === client.user.id || trustedBots.has(m.id)) continue;
        const res = await findAuditExecutor(guild, AuditLogEvent.BotAdd, m.id, 5 * 60 * 1000, true);
        if (res && isTongChu(res.executor)) { trustedBots.add(m.id); continue; }
        await m.kick('Bot lạ bị quét an ninh trục xuất').catch(() => {});
        const embed = new EmbedBuilder().setColor(0xE74C3C).setTitle('🧹 QUÉT AN NINH: TRỤC XUẤT BOT LẠ')
          .setDescription(`Đã trục xuất bot lạ **${m.user.tag}** (${m.id}) không nằm trong danh sách cho phép.`)
          .setFooter({ text: vnTime() });
        await sendLog(guild, embed, true);
      }

      // 3. Role có quyền nguy hiểm
      for (const role of guild.roles.cache.values()) {
        if (role.id === guild.id || isSafeRole(role)) continue;
        if (DANGEROUS_PERM_FLAGS.some(p => role.permissions.has(p))) {
          await removeDangerousPermissions(role);
          const embed = new EmbedBuilder().setColor(0xF39C12).setTitle('🧹 QUÉT AN NINH: GỠ QUYỀN NGUY HIỂM CỦA ROLE')
            .setDescription(`Role **${role.name}** có quyền nguy hiểm không được phép. Đã tự động gỡ bỏ.`)
            .setFooter({ text: vnTime() });
          await sendLog(guild, embed, false);
        }
      }

      // 4. @everyone có quyền nguy hiểm
      const everyoneRole = guild.roles.everyone;
      if (DANGEROUS_PERM_FLAGS.some(p => everyoneRole.permissions.has(p))) {
        await removeDangerousPermissions(everyoneRole);
        const embed = new EmbedBuilder().setColor(0xF39C12).setTitle('🧹 QUÉT AN NINH: GỠ QUYỀN NGUY HIỂM CỦA @everyone')
          .setDescription('@everyone có quyền nguy hiểm. Đã tự động gỡ bỏ.')
          .setFooter({ text: vnTime() });
        await sendLog(guild, embed, false);
      }

      // 5. Thành viên thường giữ role có quyền nguy hiểm
      for (const m of guild.members.cache.values()) {
        if (isProtectedMember(m)) continue;
        for (const role of m.roles.cache.values()) {
          if (role.id === guild.id || isSafeRole(role)) continue;
          if (DANGEROUS_PERM_FLAGS.some(p => role.permissions.has(p))) {
            await m.roles.remove(role).catch(() => {});
            const embed = new EmbedBuilder().setColor(0xE74C3C).setTitle('🧹 QUÉT AN NINH: GỠ ROLE NGUY HIỂM KHỎI THÀNH VIÊN')
              .setDescription(`Đã gỡ role **${role.name}** khỏi ${m} vì role này có quyền nguy hiểm.`)
              .setFooter({ text: vnTime() });
            await sendLog(guild, embed, true);
          }
        }
      }
    }
  } catch (e) { console.error('Lỗi proactiveSweep:', e.message); }
  finally { sweepRunning = false; }
}

// ====== READY ======
client.once('ready', () => {
  console.log(`🐉 Hệ Thống Bá Khí online: ${client.user.tag}`);
  client.user.setActivity('Trấn giữ Bá Khí Tông', { type: 3 });
  trustedBots.add(client.user.id);
  for (const id of ALLOWED_BOTS) trustedBots.add(id);

  setTimeout(proactiveSweep, 15000);
  setInterval(proactiveSweep, 60000);
});

// ====== CHÀO MỪNG + AUTO ROLE TIỂU BỐI + CHẶN BOT LẠ / RAID ======
client.on('guildMemberAdd', async (member) => {
  try {
    const guild = member.guild;
    const now = Date.now();

    if (member.user.bot) {
      if (member.id === client.user.id) return;
      let adderRes = await findAuditExecutor(guild, AuditLogEvent.BotAdd, member.id, 10000, true);
      if (!adderRes) { await new Promise(r => setTimeout(r, 2500)); adderRes = await findAuditExecutor(guild, AuditLogEvent.BotAdd, member.id, 12000, true); }
      if (!adderRes || !adderRes.executor) {
        await sendExileReport(guild, { target: member.user, reason: 'Bot lạ vào server nhưng không xác định được người thêm. Chờ Tông Chủ kiểm tra!', action: 'CẢNH BÁO BOT LẠ - KHÔNG TỰ KICK', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
        return;
      }
      if (!isTongChu(adderRes.executor)) {
        await member.kick('Bot lạ không được phép vào tông môn').catch(() => {});
        await sendExileReport(guild, { target: member.user, reason: `Bot lạ được thêm bởi ${adderRes.executor.user.tag} (không phải Tông Chủ)`, action: 'KICK BOT LẠ', actorTag: 'Hệ Thống Giám Sát' });
      } else trustedBots.add(member.id);
      return;
    }

    if (now < raidModeUntil && member.user.createdTimestamp > now - 7 * 24 * 3600 * 1000) {
      await member.kick('Đang trong Raid Mode (tài khoản mới)').catch(() => {});
      return;
    }
    raidJoins = raidJoins.filter(t => now - t < RAID_WINDOW_MS);
    raidJoins.push(now);
    if (raidJoins.length >= 5 && now > raidModeUntil) {
      raidModeUntil = now + RAID_MODE_MS;
      raidJoins = [];
      await sendExileReport(guild, { target: null, reason: 'Phát hiện >=5 tài khoản vào liên tiếp trong 30 giây. Đã bật Raid Mode 10 phút!', action: 'CẢNH BÁO RAID JOIN', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
    }

    const role = guild.roles.cache.find(r => /tiểu bối|tieu boi/i.test(r.name));
    let assigned = false;
    if (role) {
      const check = canAssignRole(guild, role);
      if (check.ok) { await member.roles.add(role).catch(() => {}); assigned = true; }
      else console.log(`⚠️ Không cấp được role "${role.name}": ${check.reason}`);
    }

    const welcomeCh = getWelcomeChannel(guild) || getBanTraChannel(guild);
    if (welcomeCh) {
      const roleText = assigned && role ? `**${role.name}**` : 'chưa được cấp role';
      const banTra = getBanTraChannel(guild);
      const introText = banTra ? `<#${banTra.id}>` : 'kênh bàn trà';
      const embed = new EmbedBuilder()
        .setTitle('🐉 BÁ KHÍ TÔNG NGHÊNH ĐÓN TÂN ĐỆ TỬ')
        .setColor(0xE74C3C)
        .setDescription(`Lại thêm một tiểu bối bước chân vào **Bá Khí Tông**: ${member}!\n\nNgươi đã được ban role ${roleText}.\nHãy vào ${introText} giới thiệu bản thân để chứng minh khí phách, đừng để bản hệ thống khinh thường!`)
        .setThumbnail(member.user.displayAvatarURL())
        .setFooter({ text: 'Không tu đạo, tu khí phách — Bá Khí Tông' });
      await welcomeCh.send({ embeds: [embed] }).catch(() => {});
    }
  } catch (e) { console.error('Lỗi guildMemberAdd:', e); }
});

// ====== TẠM BIỆT ======
client.on('guildMemberRemove', async (member) => {
  try {
    const guild = member.guild;
    if (member.user.bot) return;
    const kickRes = await findAuditExecutor(guild, AuditLogEvent.MemberKick, member.id, 12000, true);
    const banRes = await findAuditExecutor(guild, AuditLogEvent.MemberBanAdd, member.id, 12000, true);

    if (kickRes) {
      const exec = kickRes.executor;
      if (exec.id !== client.user.id && !isTongChu(exec)) {
        await sendExileReport(guild, { target: member.user, reason: `Bị ${exec.user.tag} kick khỏi server (Lý do: ${kickRes.entry.reason || 'Không rõ'})`, action: 'CẢNH BÁO KICK KHÔNG QUA TÔNG CHỦ', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
      }
      return;
    }
    if (banRes) {
      const exec = banRes.executor;
      if (exec.id !== client.user.id && !isTongChu(exec)) {
        await sendExileReport(guild, { target: member.user, reason: `Bị ${exec.user.tag} ban khỏi server (Lý do: ${banRes.entry.reason || 'Không rõ'})`, action: 'CẢNH BÁO BAN KHÔNG QUA TÔNG CHỦ', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
      }
      return;
    }

    const farewellCh = getFarewellChannel(guild);
    if (farewellCh) {
      const embed = new EmbedBuilder()
        .setTitle('🍂 MỘT KẺ NHỤC CHÍ PHI THĂNG (BỎ CHẠY)')
        .setColor(0x7F8C8D)
        .setDescription(`**${member.user.tag}** vừa nhục nhã phi thăng khỏi Bá Khí Tông.\n\nKẻ không đủ khí phách thì không trụ nổi nơi này. Đi đi, đừng ngoảnh mặt lại kẻo thiên hạ chê cười!`)
        .setThumbnail(member.user.displayAvatarURL())
        .setFooter({ text: 'Bá Khí Tông — Chỉ giữ người có khí phách' });
      await farewellCh.send({ embeds: [embed] }).catch(() => {});
    }
  } catch {}
});

// ====== TIN NHẮN: BẪY NGOẠI ĐẠO + SPAM TỐC ĐỘ ======
client.on('messageCreate', async (message) => {
  if (!message.guild || message.author.bot) return;
  const member = message.member;
  if (!member) return;
  const content = message.content || '';
  const now = Date.now();

  const ngoaiDao = getNgoaiDaoChannel(message.guild);
  if (ngoaiDao && message.channelId === ngoaiDao.id) {
    const hasSpawn = message.attachments.size > 0 || message.embeds.length > 0 || message.stickers.size > 0 || /(https?:\/\/|discord\.gg|discord\.com\/invite)/i.test(content);
    if (hasSpawn) {
      await message.delete().catch(() => {});
      if (isProtectedMember(member)) {
        await sendExileReport(message.guild, { target: member.user, reason: 'Spawn hình ảnh/liên kết tại #ngoại-đạo (Thuộc diện Trưởng Lão trở lên)', action: 'ĐÃ XÓA TIN NHẮN - CHỜ TÔNG CHỦ XỬ LÝ', actorTag: 'Hệ Thống Bá Khí', protectedCase: true });
      } else {
        await safePunishMember(message.guild, member, 'ban', 'Dám spawn hình ảnh/liên kết bẩn bửa tại Ngoại Đạo', 'Hệ Thống Bá Khí');
      }
      return;
    }
    return;
  }

  if (isProtectedMember(member)) return;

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

  const times = (spamMap.get(member.id) || []).filter(t => now - t < 6000);
  times.push(now);
  spamMap.set(member.id, times);

  if (times.length >= 3) {
    await message.delete().catch(() => {});
    const warnMsg = await message.channel.send(`${member}, Mồm có điện hay sao, nói nhanh vậy!`).catch(() => null);
    if (warnMsg) setTimeout(() => warnMsg.delete().catch(() => {}), 5000);

    const embed = new EmbedBuilder().setColor(0xE67E22).setTitle('⚡ CẢNH BÁO SPAM TỐC ĐỘ')
      .setDescription(`**${member.user.tag}** gửi tin quá nhanh (3 tin / 6 giây) tại ${message.channel}.\nCảnh báo: "Mồm có điện hay sao, nói nhanh vậy!"`)
      .setFooter({ text: vnTime() });
    await sendLog(message.guild, embed, false);

    const rec = warnMap.get(member.id) || { count: 0, first: now };
    if (now - rec.first > 60000) { rec.count = 0; rec.first = now; }
    rec.count++;
    warnMap.set(member.id, rec);

    if (rec.count >= 2 && member.moderatable) {
      await member.timeout(10 * 60 * 1000, 'Spam chat quá nhanh').catch(() => {});
      const tEmbed = new EmbedBuilder().setColor(0xE74C3C).setTitle('🔇 TIMEOUT DO SPAM TỐC ĐỘ')
        .setDescription(`**${member.user.tag}** bị cấm chat 10 phút do tái phạm spam tốc độ.`)
        .setFooter({ text: vnTime() });
      await sendLog(message.guild, tEmbed, false);
    }
    return;
  }
});

async function warnUser(member, channel, reason) {
  if (isProtectedMember(member)) return;
  const now = Date.now();
  const rec = warnMap.get(member.id) || { count: 0, first: now };
  if (now - rec.first > 60000) { rec.count = 0; rec.first = now; }
  rec.count++;
  warnMap.set(member.id, rec);
  channel.send(`${member}, ${reason} (Cảnh báo ${rec.count}/2)`).then(m => setTimeout(() => m.delete().catch(() => {}), 5000)).catch(() => {});
  if (rec.count >= 2 && member.moderatable) { warnMap.delete(member.id); await member.timeout(10 * 60 * 1000, reason).catch(() => {}); }
}

// ====== LOG XÓA TIN NHẮN ======
client.on('messageDelete', async (message) => {
  try {
    if (!message.guild || message.author?.id === client.user.id) return;
    const res = await findAuditExecutor(message.guild, AuditLogEvent.MessageDelete, message.author?.id, 10000, false);
    if (res && res.executor.id === client.user.id) return;

    const executorText = res?.executor ? `${res.executor.user.tag} (${res.executor.id})` : 'Không xác định';
    const authorText = message.author ? `${message.author.tag} (${message.author.id})` : 'Không rõ';
    const contentText = (message.content || '[Không có nội dung / ảnh]').slice(0, 300);

    const embed = new EmbedBuilder().setColor(0x3498DB).setTitle('🗑️ TIN NHẮN BỊ XÓA')
      .setDescription(`Một tin nhắn đã bị xóa tại ${message.channel}.`)
      .addFields(
        { name: 'Tác giả tin nhắn', value: authorText, inline: true },
        { name: 'Người xóa', value: executorText, inline: true },
        { name: 'Nội dung', value: contentText }
      ).setFooter({ text: vnTime() });
    await sendLog(message.guild, embed, false);
  } catch (e) { console.error('Lỗi messageDelete log:', e.message); }
});

client.on('messageDeleteBulk', async (messages, channel) => {
  try {
    if (!channel.guild) return;
    const res = await findAuditExecutor(channel.guild, AuditLogEvent.MessageBulkDelete, channel.id, 10000, false);
    if (res && res.executor.id === client.user.id) return;
    const executorText = res?.executor ? `${res.executor.user.tag} (${res.executor.id})` : 'Không xác định';
    const embed = new EmbedBuilder().setColor(0xE67E22).setTitle('🗑️ XÓA HÀNG LOẠT TIN NHẮN')
      .setDescription(`Đã xóa **${messages.size}** tin nhắn tại ${channel}.`)
      .addFields({ name: 'Người xóa', value: executorText, inline: true }).setFooter({ text: vnTime() });
    await sendLog(channel.guild, embed, false);
  } catch {}
});

// ====== LOG VOICE ======
client.on('voiceStateUpdate', async (oldState, newState) => {
  try {
    const member = newState.member || oldState.member;
    if (!member || member.user.bot) return;
    const guild = newState.guild || oldState.guild;
    let desc = null;
    if (newState.channelId && oldState.channelId !== newState.channelId) {
      desc = oldState.channelId
        ? `**${member.user.tag}** chuyển từ **${oldState.channel?.name || 'Không rõ'}** sang **${newState.channel?.name || 'Không rõ'}**`
        : `**${member.user.tag}** vào phòng **${newState.channel?.name || 'Không rõ'}**`;
    } else if (!newState.channelId && oldState.channelId) {
      desc = `**${member.user.tag}** rời phòng **${oldState.channel?.name || 'Không rõ'}**`;
    }
    if (!desc) return;
    const embed = new EmbedBuilder().setColor(0x1ABC9C).setTitle('🔊 HOẠT ĐỘNG VOICE').setDescription(desc).setFooter({ text: vnTime() });
    await sendLog(guild, embed, false);
  } catch {}
});

// ====== LOG CẤP / THÁO ROLE + CHẶN CẤP ROLE CAO ======
client.on('guildMemberUpdate', async (oldMember, newMember) => {
  try {
    const added = newMember.roles.cache.filter(r => !oldMember.roles.cache.has(r.id));
    const removed = oldMember.roles.cache.filter(r => !newMember.roles.cache.has(r.id));
    if (!added.size && !removed.size) return;

    const res = await findAuditExecutor(newMember.guild, AuditLogEvent.MemberRoleUpdate, newMember.id, 12000, false);
    const exec = res?.executor;
    if (exec && exec.id === client.user.id) return;

    const dangerousAdded = added.some(r => DANGEROUS_PERM_FLAGS.some(p => r.permissions.has(p)) || /trưởng lão|hộ pháp|chấp pháp|tông chủ/i.test(r.name));
    if (dangerousAdded && (!exec || !isTongChu(exec))) {
      for (const r of added.values()) {
        if (DANGEROUS_PERM_FLAGS.some(p => r.permissions.has(p)) || /trưởng lão|hộ pháp|chấp pháp|tông chủ/i.test(r.name)) {
          await newMember.roles.remove(r).catch(() => {});
        }
      }
      await sendExileReport(newMember.guild, {
        target: exec?.user || newMember.user,
        reason: exec ? `Cố cấp role cao (${added.map(r => r.name).join(', ')}) cho ${newMember.user.tag} trái phép` : `Phát hiện cấp role cao trái phép (${added.map(r => r.name).join(', ')}) cho ${newMember.user.tag}`,
        action: exec && isProtectedMember(exec) ? 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)' : 'GỠ ROLE + XỬ LÝ',
        actorTag: 'Hệ Thống Giám Sát',
        protectedCase: exec ? isProtectedMember(exec) : true
      });
      if (exec && !isProtectedMember(exec)) {
        await safePunishMember(newMember.guild, exec, 'kick', `Cấp role cao trái phép cho ${newMember.user.tag}`, 'Hệ Thống Giám Sát');
      }
      return;
    }

    const execText = exec ? `${exec.user.tag} (${exec.id})` : 'Không xác định';
    const lines = [];
    if (added.size) lines.push(`➕ Cấp: ${added.map(r => `**${r.name}**`).join(', ')}`);
    if (removed.size) lines.push(`➖ Tháo: ${removed.map(r => `**${r.name}**`).join(', ')}`);
    const embed = new EmbedBuilder().setColor(removed.size ? 0xE67E22 : 0x2ECC71).setTitle('🎭 THAY ĐỔI VAI TRÒ THÀNH VIÊN')
      .setDescription(`Thành viên: ${newMember}\nNgười thực hiện: ${execText}`)
      .addFields({ name: 'Chi tiết', value: lines.join('\n').slice(0, 1024) }).setFooter({ text: vnTime() });
    await sendLog(newMember.guild, embed, false);
  } catch {}
});

// ====== BẮT BAN NATIVE ======
client.on('guildBanAdd', async (ban) => {
  try {
    const guild = ban.guild;
    const res = await findAuditExecutor(guild, AuditLogEvent.MemberBanAdd, ban.user.id, 12000, false);
    if (!res) return;
    const exec = res.executor;
    if (exec.id === client.user.id || isTongChu(exec)) return;
    const nuke = trackAnomaly(guild, exec.id, 'ban', 2, ANOMALY_WINDOW_MS);
    if (nuke) await handleAnomaly(guild, exec, `Ban liên tiếp nhiều người (Nghi vấn Nuke) - nạn nhân gần nhất: ${ban.user.tag}`, true);
    else await sendExileReport(guild, { target: ban.user, reason: `Bị ${exec.user.tag} ban (Lý do: ${res.entry.reason || 'Không rõ'})`, action: 'CẢNH BÁO BAN KHÔNG QUA TÔNG CHỦ', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
  } catch {}
});

// ====== CHỐNG NUKE KÊNH / ROLE / NÂNG QUYỀN ======
client.on('channelDelete', async (channel) => {
  if (!channel.guild) return;
  const res = await findAuditExecutor(channel.guild, AuditLogEvent.ChannelDelete, channel.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;
  if (isProtectedMember(exec)) { await sendExileReport(channel.guild, { target: exec.user, reason: `Xóa kênh ${channel.name}`, action: 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)', actorTag: 'Hệ Thống Giám Sát', protectedCase: true }); return; }
  const anomaly = trackAnomaly(channel.guild, exec.id, 'channelDelete', 2, ANOMALY_WINDOW_MS);
  if (anomaly) await handleAnomaly(channel.guild, exec, `Xóa liên tiếp nhiều kênh (gần nhất: ${channel.name})`, true);
  else await sendExileReport(channel.guild, { target: exec.user, reason: `Xóa kênh ${channel.name} trái phép`, action: 'CẢNH BÁO XÓA KÊNH - CHỜ TÔNG CHỦ', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
});

client.on('channelCreate', async (channel) => {
  if (!channel.guild) return;
  await ensureBotPermissionsForChannel(channel);
  const res = await findAuditExecutor(channel.guild, AuditLogEvent.ChannelCreate, channel.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;
  const anomaly = trackAnomaly(channel.guild, exec.id, 'channelCreate', 4, ANOMALY_WINDOW_MS);
  if (anomaly) await handleAnomaly(channel.guild, exec, 'Tạo kênh hàng loạt bất thường (Nghi vấn Spam/Nuke)', false);
});

client.on('roleDelete', async (role) => {
  const res = await findAuditExecutor(role.guild, AuditLogEvent.RoleDelete, role.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;
  if (isProtectedMember(exec)) { await sendExileReport(role.guild, { target: exec.user, reason: `Xóa role ${role.name}`, action: 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)', actorTag: 'Hệ Thống Giám Sát', protectedCase: true }); return; }
  const anomaly = trackAnomaly(role.guild, exec.id, 'roleDelete', 2, ANOMALY_WINDOW_MS);
  if (anomaly) await handleAnomaly(role.guild, exec, `Xóa liên tiếp nhiều role (gần nhất: ${role.name})`, true);
  else await sendExileReport(role.guild, { target: exec.user, reason: `Xóa role ${role.name} trái phép`, action: 'CẢNH BÁO PHÁ ROLE - CHỜ TÔNG CHỦ', actorTag: 'Hệ Thống Giám Sát', protectedCase: true });
});

client.on('roleCreate', async (role) => {
  const res = await findAuditExecutor(role.guild, AuditLogEvent.RoleCreate, role.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;
  const anomaly = trackAnomaly(role.guild, exec.id, 'roleCreate', 3, ANOMALY_WINDOW_MS);
  if (anomaly) await handleAnomaly(role.guild, exec, 'Tạo role hàng loạt bất thường', false);
});

client.on('roleUpdate', async (oldRole, newRole) => {
  const becameDangerous = DANGEROUS_PERM_FLAGS.some(p => !oldRole.permissions.has(p) && newRole.permissions.has(p));
  if (!becameDangerous) return;
  const res = await findAuditExecutor(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;
  const safe = oldRole.permissions.toArray().filter(p => !DANGEROUS_PERM_NAMES.includes(p));
  await newRole.setPermissions(safe).catch(() => {});
  await sendExileReport(newRole.guild, { target: exec.user, reason: `Cố nâng quyền nguy hiểm cho role **${newRole.name}** — Đã tự động hoàn tác!`, action: isProtectedMember(exec) ? 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)' : 'CHẶN NÂNG QUYỀN + XỬ LÝ', actorTag: 'Hệ Thống Giám Sát', protectedCase: isProtectedMember(exec) });
  if (!isProtectedMember(exec)) await safePunishMember(newRole.guild, exec, 'ban', `Cố nâng quyền nguy hiểm cho role ${newRole.name}`, 'Hệ Thống Giám Sát');
});

client.on('webhooksUpdate', async (channel) => {
  try {
    const guild = channel.guild;
    const res = await findAuditExecutor(guild, AuditLogEvent.WebhookCreate, null, 10000, false);
    if (!res) return;
    const exec = res.executor;
    if (exec.id === client.user.id || isTongChu(exec)) return;
    await sendExileReport(guild, { target: exec.user, reason: `Tạo/cập nhật webhook trái phép tại ${channel}`, action: isProtectedMember(exec) ? 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)' : 'XÓA WEBHOOK + XỬ LÝ', actorTag: 'Hệ Thống Giám Sát', protectedCase: isProtectedMember(exec) });
    if (!isProtectedMember(exec)) {
      const hooks = await channel.fetchWebhooks().catch(() => null);
      if (hooks) for (const wh of hooks.values()) if (wh.owner?.id === exec.id) await wh.delete('Webhook trái phép').catch(() => {});
      await safePunishMember(guild, exec, 'kick', 'Tạo webhook trái phép', 'Hệ Thống Giám Sát');
    }
  } catch {}
});

client.login(process.env.TOKEN);
