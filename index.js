const {
  Client, GatewayIntentBits, SlashCommandBuilder, EmbedBuilder,
  ChannelType, PermissionFlagsBits, ActionRowBuilder, ButtonBuilder,
  ButtonStyle, ActivityType, AuditLogEvent
} = require('discord.js');
const express = require('express');

// ====== WEB KEEP-ALIVE ======
const app = express();
app.get('/', (req, res) => res.send('🐉 Hệ Thống Bá Khí đang trấn giữ 24/7!'));
const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Web keep-alive cổng ${port}`));

// ====== CHỐNG CRASH ======
process.on('unhandledRejection', (err) => console.error('⚠️ UnhandledRejection:', err));
process.on('uncaughtException', (err) => console.error('⚠️ UncaughtException:', err));

// ====== CẤU HÌNH ======
const GUILD_ID = process.env.GUILD_ID;
const ANCHOR_KEYWORD = 'tạp vụ nha đầu ngốc';
const WELCOME_ROLE_KEYWORD = 'tiểu bối';
const MAX_AUTO_PUNISH_PER_MIN = 3;
const AUTO_LOCK_MS = 10 * 60 * 1000;
const RAID_WINDOW_MS = 30 * 1000;
const RAID_MODE_MS = 10 * 60 * 1000;

const BASE_PERMS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.Connect,
  PermissionFlagsBits.Speak,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.AddReactions,
  PermissionFlagsBits.UseApplicationCommands
];

// ====== BOT ======
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildPresences,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates
  ]
});

// ====== TRẠNG THÁI ======
const tempVoices = new Map();
const spamMap = new Map();
const repeatMap = new Map();
const warnMap = new Map();
const pendingModActions = new Map();
const recentAuditCache = new Set();
const anomalyTracker = new Map();

let autoPunishTimes = [];
let defenseLockedUntil = 0;
let raidJoins = [];
let raidModeUntil = 0;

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
const getNghiSuChannel = g => findTextChannel(g, /nghị[- ]?sự|nghi[- ]?su/i);
const getWelcomeChannel = g => findTextChannel(g, /bái[- ]?sư|bai[- ]?su|chào[- ]?mừng|welcome/i);
const getFarewellChannel = g => findTextChannel(g, /phi[- ]?thăng|phi[- ]?thang|tạm[- ]?biệt|goodbye/i);
const getBanTraChannel = g => findTextChannel(g, /bàn[- ]?trà|ban[- ]?tra/i);
const getNgoaiDaoChannel = g => findTextChannel(g, /ngoại[- ]?đạo|ngoai[- ]?dao/i);
const getLogChannel = g => findTextChannel(g, /nhật[- ]?kí|nhật[- ]?ký|nhat[- ]?ky|audit[- ]?log/i);

// ====== ROLE & QUYỀN ======
function getBotAnchor(guild) {
  const anchor = guild.roles.cache.find(r => r.name.toLowerCase().includes(ANCHOR_KEYWORD));
  if (anchor) return anchor;
  const highest = guild.members.me?.roles?.highest;
  return highest && highest.id !== guild.id ? highest : null;
}

function getTruongLaoPos(guild) {
  const r = guild.roles.cache.find(role => /trưởng lão|truong lao/i.test(role.name));
  return r ? r.position : null;
}

function isTongChu(member) {
  if (!member) return false;
  if (member.id === member.guild.ownerId) return true;
  return member.roles.cache.some(r => /tông chủ|tong chu|phó tông chủ/i.test(r.name));
}

function isHoPhap(member) {
  if (!member) return false;
  return member.roles.cache.some(r => /hộ pháp|ho phap|chấp pháp|chấp sự/i.test(r.name));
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
  const anchor = getBotAnchor(guild);
  if (!anchor) return { ok: false, reason: 'Không tìm thấy role mốc của bot.' };
  if (role.position >= anchor.position) return { ok: false, reason: `Role ${role.name} nằm ngang hoặc trên role bot.` };
  return { ok: true };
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

// ====== BÁO CÁO TRỤC XUẤT ======
async function sendExileReport(guild, {
  title, target, reason, action = 'TRỤC XUẤT',
  actorTag = 'Hệ Thống Bá Khí', protectedCase = false, extraFields = []
}) {
  try {
    const ch = getExileChannel(guild) || getLogChannel(guild) || getNghiSuChannel(guild);
    if (!ch) return;

    const targetText = target ? `${target.tag || target.username || target.id} (${target.id})` : 'Không xác định';
    const finalTitle = title || (protectedCase ? '⚠️ CẢNH BÁO AN NINH — CHỜ TÔNG CHỦ' : '🚫 THIÊN ĐẠO TRỤC XUẤT');

    const embed = new EmbedBuilder()
      .setColor(protectedCase ? 0xF39C12 : 0xE74C3C)
      .setTitle(finalTitle)
      .setTimestamp();

    if (protectedCase) {
      embed.setDescription(
        `⚠️ **Phát hiện bất thường nhưng đối tượng thuộc diện bảo vệ (Trưởng Lão trở lên / Tông Chủ / Bot).**\n` +
        `Hệ thống **KHÔNG tự động xử lý** để tránh sai sót. Kính trình Tông Chủ xem xét!\n\n` +
        `**Đối tượng:** ${targetText}\n**Dấu hiệu:** ${reason}`
      );
    } else {
      embed.setDescription(
        `Thiên đạo lẫn cả toàn tông đã thấy sự bẩn bửa, súc sinh của bạn.\n\n` +
        `**Kẻ phạm tội:** ${targetText}\n` +
        `**Tội trạng:** ${reason}\n\n` +
        `Ngươi đã bị trời đất phế căn cơ, tước bỏ mọi tư cách đệ tử Bá Khí Tông và **CÚT ĐI**! Đừng bao giờ ngoảnh mặt lại nơi này!`
      );
    }

    embed.addFields(
      { name: 'Hình phạt', value: action, inline: true },
      { name: 'Người thực thi', value: actorTag, inline: true },
      { name: 'Thời gian', value: vnTime(), inline: true },
      ...extraFields.filter(Boolean)
    );

    const content = protectedCase && guild.ownerId ? `<@${guild.ownerId}> 🚨 Cần Tông Chủ xử lý thủ công!` : undefined;
    await ch.send({ content, embeds: [embed] }).catch(() => {});
  } catch (e) { console.error('Lỗi sendExileReport:', e.message); }
}

// ====== XỬ LÝ AN TOÀN ======
async function safePunishMember(guild, member, actionType, reason, actorTag = 'Hệ Thống Bá Khí') {
  if (!member) return { ok: false, reason: 'Không tìm thấy thành viên.' };

  if (member.id === guild.ownerId || member.id === client.user.id || member.user.bot) {
    await sendExileReport(guild, {
      target: member.user, reason, action: 'KHÔNG XỬ LÝ (ĐỐI TƯỢNG BẢO VỆ)',
      actorTag, protectedCase: true
    });
    return { ok: false, reason: 'protected' };
  }

  if (isProtectedMember(member)) {
    await sendExileReport(guild, {
      target: member.user, reason, action: 'KHÔNG TỰ ĐỘNG XỬ LÝ (ROLE TRƯỞNG LÃO TRỞ LÊN)',
      actorTag, protectedCase: true
    });
    return { ok: false, reason: 'protected_role' };
  }

  if (!canAutoPunish()) {
    await sendExileReport(guild, {
      target: member.user,
      reason: `${reason} (Bị khóa do hệ thống đã xử lý quá nhiều trong 1 phút)`,
      action: 'TẠM KHÓA TỰ ĐỘNG - CHỜ TÔNG CHỦ',
      actorTag, protectedCase: true
    });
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

    await sendExileReport(guild, {
      target: member.user, reason, action: 'THẤT BẠI (Thiếu quyền hoặc cấp bậc cao hơn bot)',
      actorTag, protectedCase: true
    });
    return { ok: false, reason: 'unactionable' };
  } catch (e) {
    console.error('safePunishMember error:', e.message);
    return { ok: false, reason: e.message };
  }
}

// ====== AUDIT LOG ======
async function findAuditExecutor(guild, type, targetId, withinMs = 12000, includeBot = false) {
  try {
    const logs = await guild.fetchAuditLogs({ limit: 8, type });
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

// ====== PHÁT HIỆN BẤT THƯỜNG ======
function trackAnomaly(guild, executorId, eventKey, threshold, windowMs) {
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
    await sendExileReport(guild, {
      target: executor.user, reason: description,
      action: 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)',
      actorTag: 'Hệ Thống Giám Sát', protectedCase: true
    });
    return;
  }

  await safePunishMember(guild, executor, severe ? 'ban' : 'timeout', description, 'Hệ Thống Giám Sát An Ninh');
}

// ====== CHỐNG SPAM & BẪY NGOẠI ĐẠO ======
async function warnUser(member, channel, reason) {
  if (isProtectedMember(member)) return;

  const now = Date.now();
  const rec = warnMap.get(member.id) || { count: 0, first: now };
  if (now - rec.first > 60000) { rec.count = 0; rec.first = now; }
  rec.count++;
  warnMap.set(member.id, rec);

  channel.send(`${member}, ${reason} (Cảnh báo ${rec.count}/2)`)
    .then(m => setTimeout(() => m.delete().catch(() => {}), 5000)).catch(() => {});

  if (rec.count >= 2) {
    warnMap.delete(member.id);
    if (member.moderatable) {
      await member.timeout(10 * 60 * 1000, reason).catch(() => {});
      await sendExileReport(member.guild, {
        target: member.user, reason: `Tái phạm spam: ${reason}`,
        action: 'TIMEOUT 10 PHÚT', actorTag: 'Hệ Thống Phòng Thủ', protectedCase: false
      });
    }
  }
}

async function handleMessageDefense(message) {
  if (!message.guild || message.author.bot) return false;
  const member = message.member;
  if (!member) return false;

  const content = message.content || '';
  const now = Date.now();

  // 1. Bẫy kênh NGOẠI ĐẠO
  const ngoaiDao = getNgoaiDaoChannel(message.guild);
  if (ngoaiDao && message.channelId === ngoaiDao.id) {
    const hasSpawn = message.attachments.size > 0 ||
                     message.embeds.length > 0 ||
                     message.stickers.size > 0 ||
                     /(https?:\/\/|discord\.gg|discord\.com\/invite)/i.test(content);

    if (hasSpawn) {
      await message.delete().catch(() => {});
      if (isProtectedMember(member)) {
        await sendExileReport(message.guild, {
          target: member.user,
          reason: 'Spawn hình ảnh/liên kết tại #ngoại-đạo (Thuộc diện Trưởng Lão trở lên)',
          action: 'ĐÃ XÓA TIN NHẮN - CHỜ TÔNG CHỦ XỬ LÝ',
          actorTag: 'Hệ Thống Bá Khí', protectedCase: true
        });
      } else {
        await safePunishMember(message.guild, member, 'ban', 'Dám spawn hình ảnh/liên kết bẩn bửa tại Ngoại Đạo', 'Hệ Thống Bá Khí');
      }
      return true;
    }
  }

  if (isProtectedMember(member)) return false;

  // 2. Link / invite
  if (/(https?:\/\/|discord\.gg|discord\.com\/invite)/i.test(content) &&
      !member.permissions.has(PermissionFlagsBits.ManageMessages) && !isHoPhap(member)) {
    await message.delete().catch(() => {});
    await warnUser(member, message.channel, 'Không được gửi link/invite khi chưa được phép!');
    return true;
  }

  // 3. Tag @everyone
  if (message.mentions.everyone && !member.permissions.has(PermissionFlagsBits.MentionEveryone)) {
    await message.delete().catch(() => {});
    await warnUser(member, message.channel, 'Không được tag @everyone/@here!');
    return true;
  }

  // 4. Tag quá nhiều
  if (message.mentions.users.size + message.mentions.roles.size > 5) {
    await message.delete().catch(() => {});
    await warnUser(member, message.channel, 'Tag quá nhiều người!');
    return true;
  }

  // 5. Flood
  const arr = (spamMap.get(member.id) || []).filter(t => now - t < 7000);
  arr.push(now);
  spamMap.set(member.id, arr);
  if (arr.length >= 5) {
    await message.delete().catch(() => {});
    await warnUser(member, message.channel, 'Spam tin nhắn quá nhanh!');
    return true;
  }

  // 6. Lặp nội dung
  if (content.length >= 3) {
    const rec = repeatMap.get(member.id) || { content: '', ts: [] };
    const ts = rec.ts.filter(t => now - t < 15000);
    if (rec.content === content) ts.push(now);
    else { rec.content = content; ts.length = 0; ts.push(now); }
    rec.ts = ts;
    repeatMap.set(member.id, rec);
    if (repeatMap.size > 500) repeatMap.clear();
    if (ts.length >= 3) {
      await message.delete().catch(() => {});
      await warnUser(member, message.channel, 'Spam nội dung lặp lại!');
      return true;
    }
  }

  // 7. Viết hoa toàn bộ
  if (content.length >= 15 && content === content.toUpperCase() && /[A-Z]{10,}/.test(content)) {
    await message.delete().catch(() => {});
    await warnUser(member, message.channel, 'Hạn chế viết hoa toàn bộ!');
    return true;
  }

  // 8. Spam emoji
  const emojis = (content.match(/<a?:\w+:\d+>|[\u{1F300}-\u{1FAFF}]/gu) || []).length;
  if (emojis >= 8) {
    await message.delete().catch(() => {});
    await warnUser(member, message.channel, 'Spam emoji!');
    return true;
  }

  return false;
}

// ====== THỐNG KÊ KÊNH VOICE ======
async function updateStats() {
  if (!GUILD_ID) return;
  try {
    const guild = await client.guilds.fetch(GUILD_ID);
    await guild.members.fetch();

    const existingTotal = guild.channels.cache.find(c => c.type === ChannelType.GuildVoice && c.name.startsWith('👥'));
    const existingStatus = guild.channels.cache.find(c => c.type === ChannelType.GuildVoice && c.name.startsWith('🟢'));
    const existingDate = guild.channels.cache.find(c => c.type === ChannelType.GuildVoice && c.name.startsWith('📅'));

    let category = existingTotal?.parent || existingStatus?.parent || existingDate?.parent;
    if (!category) category = guild.channels.cache.find(c => c.type === ChannelType.GuildCategory && c.name.includes('THỐNG KÊ'));
    const NEW_CAT_NAME = '╔═══『 🐉 BÁ KHÍ TÔNG 』═══╗';
    if (!category) {
      category = await guild.channels.create({ name: NEW_CAT_NAME, type: ChannelType.GuildCategory }).catch(() => null);
    } else if (category.name !== NEW_CAT_NAME) {
      await category.setName(NEW_CAT_NAME).catch(() => {});
    }
    if (!category) return;

    const total = guild.memberCount;
    const online = guild.members.cache.filter(m => m.presence?.status === 'online').size;
    const offline = guild.members.cache.filter(m => !m.presence || m.presence.status === 'offline').size;
    const idle = guild.members.cache.filter(m => m.presence?.status === 'idle').size;

    const now = new Date(Date.now() + 7 * 3600 * 1000);
    const dd = String(now.getUTCDate()).padStart(2, '0');
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const yyyy = now.getUTCFullYear();

    const stats = [
      { prefix: '📅', name: `📅｜${dd}/${mm}/${yyyy}｜Khí Trời Hôm Nay` },
      { prefix: '👥', name: `👥｜Tổng Đệ Tử: ${total}` },
      { prefix: '🟢', name: `🟢｜Online: ${online}  ⚫｜Offline: ${offline}  🌙｜Treo: ${idle}` }
    ];

    for (const s of stats) {
      let ch = guild.channels.cache.find(c => c.type === ChannelType.GuildVoice && c.name.startsWith(s.prefix));
      if (!ch) {
        await guild.channels.create({
          name: s.name, type: ChannelType.GuildVoice, parent: category.id,
          permissionOverwrites: [{ id: guild.roles.everyone.id, deny: [PermissionFlagsBits.Connect] }]
        }).catch(() => {});
      } else {
        if (ch.name !== s.name) await ch.setName(s.name).catch(() => {});
        if (ch.parentId !== category.id) await ch.setParent(category.id, { lockPermissions: false }).catch(() => {});
      }
    }
  } catch (e) { console.log('Lỗi updateStats:', e.message); }
}

// ====== CẤP QUYỀN BOT Ở KÊNH QUAN TRỌNG ======
async function ensureBotAccess(guild) {
  try {
    const me = guild.members.me;
    if (!me) return;

    const keyChannels = [
      getExileChannel(guild), getNghiSuChannel(guild), getWelcomeChannel(guild),
      getFarewellChannel(guild), getNgoaiDaoChannel(guild), getLogChannel(guild), getBanTraChannel(guild)
    ].filter(Boolean);

    for (const ch of keyChannels) {
      await ch.permissionOverwrites.edit(me, {
        ViewChannel: true, SendMessages: true, ReadMessageHistory: true,
        EmbedLinks: true, AttachFiles: true, ManageMessages: true
      }).catch(() => {});
    }
  } catch (e) { console.log('Lỗi ensureBotAccess:', e.message); }
}

// ====== KHÓA AN NINH KHU NỘI BỘ ======
async function enforceInternalSecurity(guild) {
  try {
    await guild.channels.fetch().catch(() => {});
    await guild.roles.fetch().catch(() => {});

    const me = guild.members.me;
    if (!me) return;

    const everyone = guild.roles.everyone;
    const tlCategory = guild.channels.cache.find(c =>
      c.type === ChannelType.GuildCategory && /trưởng lão|truong lao/i.test(c.name)
    );

    const truongLaoRole = guild.roles.cache.find(r => /trưởng lão|truong lao/i.test(r.name));
    const hoPhapRole = guild.roles.cache.find(r => /hộ pháp|ho phap|chấp pháp/i.test(r.name));
    const tieuBoiRole = guild.roles.cache.find(r => /tiểu bối|tieu boi/i.test(r.name));
    const suThucRole = guild.roles.cache.find(r => /sư thúc|su thuc/i.test(r.name));
    const tongChuRole = guild.roles.cache.find(r => /tông chủ|tong chu/i.test(r.name));
    const botAnchor = getBotAnchor(guild);

    if (tlCategory) {
      await tlCategory.permissionOverwrites.edit(everyone, { ViewChannel: false }).catch(() => {});
      for (const r of [tieuBoiRole, suThucRole, truongLaoRole, hoPhapRole].filter(Boolean)) {
        await tlCategory.permissionOverwrites.edit(r, { ViewChannel: false }).catch(() => {});
      }

      if (tongChuRole) {
        await tlCategory.permissionOverwrites.edit(tongChuRole, {
          ViewChannel: true, SendMessages: true, ReadMessageHistory: true,
          ManageChannels: true, ManageMessages: true
        }).catch(() => {});
      }
      if (botAnchor) {
        await tlCategory.permissionOverwrites.edit(botAnchor, {
          ViewChannel: true, SendMessages: true, ReadMessageHistory: true,
          ManageChannels: true, ManageMessages: true, EmbedLinks: true, AttachFiles: true
        }).catch(() => {});
      }

      let matThatVoice = guild.channels.cache.find(c =>
        c.type === ChannelType.GuildVoice && c.parentId === tlCategory.id &&
        /mật[- ]?thất|mat[- ]?that/i.test(c.name)
      );
      if (!matThatVoice) {
        matThatVoice = await guild.channels.create({
          name: '🔊｜Mật-Thất-Voice',
          type: ChannelType.GuildVoice,
          parent: tlCategory.id,
          permissionOverwrites: [
            { id: everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
            { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.ManageChannels] }
          ]
        }).catch(() => null);
      }

      const children = [...tlCategory.children.cache.values()];
      if (matThatVoice && !children.some(c => c.id === matThatVoice.id)) children.push(matThatVoice);

      for (const ch of children) {
        const lower = ch.name.toLowerCase();

        if (guild.ownerId && ch.permissionOverwrites.cache.has(guild.ownerId)) {
          await ch.permissionOverwrites.delete(guild.ownerId).catch(() => {});
        }

        await ch.permissionOverwrites.edit(everyone, { ViewChannel: false }).catch(() => {});
        for (const r of [tieuBoiRole, suThucRole].filter(Boolean)) {
          await ch.permissionOverwrites.edit(r, { ViewChannel: false }).catch(() => {});
        }

        if (botAnchor) {
          await ch.permissionOverwrites.edit(botAnchor, {
            ViewChannel: true, SendMessages: true, ReadMessageHistory: true,
            ManageChannels: true, ManageMessages: true, EmbedLinks: true, AttachFiles: true
          }).catch(() => {});
        }
        if (tongChuRole) {
          await ch.permissionOverwrites.edit(tongChuRole, {
            ViewChannel: true, SendMessages: true, ReadMessageHistory: true,
            ManageChannels: true, ManageMessages: true
          }).catch(() => {});
        }

        const isNghiSu = /nghị[- ]?sự|nghi[- ]?su/i.test(lower);
        const isMatThat = ch.id === matThatVoice?.id;

        if (isNghiSu || isMatThat) {
          for (const r of [truongLaoRole, hoPhapRole].filter(Boolean)) {
            if (ch.type === ChannelType.GuildText) {
              await ch.permissionOverwrites.edit(r, {
                ViewChannel: true, SendMessages: true, ReadMessageHistory: true,
                AttachFiles: true, EmbedLinks: true
              }).catch(() => {});
            } else if (ch.type === ChannelType.GuildVoice) {
              await ch.permissionOverwrites.edit(r, {
                ViewChannel: true, Connect: true, Speak: true
              }).catch(() => {});
            }
          }
        } else {
          for (const r of [truongLaoRole, hoPhapRole].filter(Boolean)) {
            await ch.permissionOverwrites.edit(r, { ViewChannel: false }).catch(() => {});
          }
        }
      }
    }

    const oldMemCh = guild.channels.cache.find(c =>
      c.type === ChannelType.GuildText && /bộ[- ]?nhớ|bo[- ]?nho|memory/i.test(c.name)
    );
    if (oldMemCh) {
      await oldMemCh.delete('Dọn kênh bộ nhớ AI cũ để bảo mật').catch(() => {});
      console.log('🧹 Đã xóa kênh bộ nhớ AI cũ:', oldMemCh.name);
    }

    console.log('🛡️ Đã khóa an ninh khu Trưởng Lão Đường!');
  } catch (e) { console.error('❌ Lỗi enforceInternalSecurity:', e.message); }
}

// ====== TẠO ROLE CÒN THIẾU ======
async function createMissingRoles(guild) {
  const templates = [
    { kw: 'trưởng lão', name: '📜 Trưởng Lão', color: 0x9B59B6 },
    { kw: 'hộ pháp', name: '🛡️ Hộ Pháp', color: 0x3498DB },
    { kw: 'sư thúc', name: '🧙 Sư thúc', color: 0x1ABC9C },
    { kw: 'tiểu bối', name: 'Tiểu bối', color: 0x95A5A6 }
  ];

  for (const t of templates) {
    const exists = guild.roles.cache.find(r => r.name.toLowerCase().includes(t.kw));
    if (exists) continue;
    const role = await guild.roles.create({
      name: t.name, colors: { primaryColor: t.color }, hoist: true,
      permissions: BASE_PERMS, reason: 'Khởi tạo role còn thiếu'
    }).catch(() => null);
    if (role) console.log(`✅ Đã tạo role thiếu: ${role.name}`);
  }
}

// ====== DANH SÁCH LỆNH ======
const commands = [
  new SlashCommandBuilder().setName('help').setDescription('Hướng dẫn Hệ Thống Bá Khí'),
  new SlashCommandBuilder().setName('ping').setDescription('Kiểm tra tốc độ hệ thống'),
  new SlashCommandBuilder().setName('serverinfo').setDescription('Thông tin server Bá Khí Tông'),
  new SlashCommandBuilder().setName('userinfo').setDescription('Thông tin thành viên').addUserOption(o => o.setName('user').setDescription('Chọn người').setRequired(false)),
  new SlashCommandBuilder().setName('homnay').setDescription('Xem ngày giờ Việt Nam hôm nay'),
  new SlashCommandBuilder().setName('poll').setDescription('Tạo bình chọn').addStringOption(o => o.setName('noidung').setDescription('Nội dung').setRequired(true)),
  new SlashCommandBuilder().setName('xem-mau').setDescription('Xem trước mẫu tin nhắn hệ thống (Tông Chủ)')
    .addStringOption(o => o.setName('loai').setDescription('Chọn mẫu').setRequired(true)
      .addChoices(
        { name: 'Chào mừng nhập môn', value: 'welcome' },
        { name: 'Phi thăng (tạm biệt)', value: 'farewell' },
        { name: 'Trục xuất (ban)', value: 'exile' }
      )),
  new SlashCommandBuilder().setName('caidat-vaitro').setDescription('Tạo role thiếu & khóa an ninh nội bộ (Admin)').setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('setupstats').setDescription('Cập nhật kênh thống kê (Admin)').setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('clear').setDescription('Xóa tin nhắn (Chỉ Tông Chủ)')
    .addIntegerOption(o => o.setName('soluong').setDescription('1-100').setRequired(true).setMinValue(1).setMaxValue(100)),
  new SlashCommandBuilder().setName('kick').setDescription('Kick / Đề xuất Kick (Hộ Pháp cần duyệt)')
    .addUserOption(o => o.setName('user').setDescription('Người bị kick').setRequired(true))
    .addStringOption(o => o.setName('lydo').setDescription('Lý do').setRequired(false)),
  new SlashCommandBuilder().setName('ban').setDescription('Ban / Đề xuất Ban (Hộ Pháp cần duyệt)')
    .addUserOption(o => o.setName('user').setDescription('Người bị ban').setRequired(true))
    .addStringOption(o => o.setName('lydo').setDescription('Lý do').setRequired(false)),
  new SlashCommandBuilder().setName('timeout').setDescription('Cấm chat tạm thời (Mod)').setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption(o => o.setName('user').setDescription('Người bị phạt').setRequired(true))
    .addIntegerOption(o => o.setName('phut').setDescription('Số phút').setRequired(true).setMinValue(1).setMaxValue(10080)),
  new SlashCommandBuilder().setName('slowmode').setDescription('Đặt slowmode (Mod)').setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .addIntegerOption(o => o.setName('giay').setDescription('Giây (0 tắt)').setRequired(true).setMinValue(0).setMaxValue(21600)),
  new SlashCommandBuilder().setName('say').setDescription('Bot nói thay (Admin)').setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption(o => o.setName('noidung').setDescription('Nội dung').setRequired(true)),
].map(c => c.toJSON());

// ====== READY ======
client.once('ready', async () => {
  console.log(`🐉 Hệ Thống Bá Khí online: ${client.user.tag}`);
  client.user.setActivity('Trấn giữ Bá Khí Tông', { type: ActivityType.Watching });

  try {
    if (GUILD_ID) {
      const guild = await client.guilds.fetch(GUILD_ID);
      await guild.commands.set(commands);
      console.log('✅ Đã đăng ký lệnh tại server!');
      await ensureBotAccess(guild);
      await enforceInternalSecurity(guild);
    } else {
      await client.application.commands.set(commands);
    }
  } catch (e) { console.error('Lỗi ready:', e); }

  setInterval(updateStats, 10 * 60 * 1000);
  updateStats();
});

// ====== CHÀO MỪNG / CHẶN BOT LẠ / RAID ======
client.on('guildMemberAdd', async (member) => {
  try {
    const guild = member.guild;
    const now = Date.now();

    if (member.user.bot) {
      if (member.id === client.user.id) return;

      let adderRes = await findAuditExecutor(guild, AuditLogEvent.BotAdd, member.id, 10000, true);
      if (!adderRes) {
        await new Promise(r => setTimeout(r, 2500));
        adderRes = await findAuditExecutor(guild, AuditLogEvent.BotAdd, member.id, 12000, true);
      }

      if (!adderRes || !adderRes.executor) {
        await sendExileReport(guild, {
          target: member.user,
          reason: 'Bot lạ vào server nhưng không xác định được người thêm (Audit chậm). Chờ Tông Chủ kiểm tra!',
          action: 'CẢNH BÁO BOT LẠ - KHÔNG TỰ KICK',
          actorTag: 'Hệ Thống Giám Sát', protectedCase: true
        });
        return;
      }

      if (!isTongChu(adderRes.executor)) {
        await member.kick('Bot lạ không được phép vào tông môn').catch(() => {});
        await sendExileReport(guild, {
          target: member.user,
          reason: `Bot lạ được thêm bởi ${adderRes.executor.user.tag} (không phải Tông Chủ)`,
          action: 'KICK BOT LẠ', actorTag: 'Hệ Thống Giám Sát'
        });
      }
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
      await sendExileReport(guild, {
        target: null,
        reason: 'Phát hiện >=5 tài khoản vào liên tiếp trong 30 giây. Đã bật Raid Mode 10 phút!',
        action: 'CẢNH BÁO RAID JOIN', actorTag: 'Hệ Thống Giám Sát', protectedCase: true
      });
    }

    const role = guild.roles.cache.find(r => r.name.toLowerCase().includes(WELCOME_ROLE_KEYWORD));
    let assigned = false;
    if (role && canAssignRole(guild, role).ok) {
      await member.roles.add(role).catch(() => {});
      assigned = true;
    }

    const welcomeCh = getWelcomeChannel(guild) || getBanTraChannel(guild);
    if (welcomeCh) {
      const roleText = assigned && role ? `**${role.name}**` : 'chưa được cấp role';
      const banTra = getBanTraChannel(guild);
      const introText = banTra ? `<#${banTra.id}>` : 'kênh bàn trà';
      const embed = new EmbedBuilder()
        .setTitle('🐉 BÁ KHÍ TÔNG NGHÊNH ĐÓN TÂN ĐỆ TỬ')
        .setColor(0xE74C3C)
        .setDescription(
          `Lại thêm một tiểu bối bước chân vào **Bá Khí Tông**: ${member}!\n\n` +
          `Ngươi đã được ban role ${roleText}.\n` +
          `Hãy vào ${introText} giới thiệu bản thân để chứng minh khí phách, đừng để bản hệ thống khinh thường!`
        )
        .setThumbnail(member.user.displayAvatarURL())
        .setFooter({ text: 'Không tu đạo, tu khí phách — Bá Khí Tông' });
      await welcomeCh.send({ embeds: [embed] }).catch(() => {});
    }
  } catch (e) { console.error('Lỗi guildMemberAdd:', e); }
});

// ====== TẠM BIỆT / BẮT KICK NATIVE ======
client.on('guildMemberRemove', async (member) => {
  try {
    const guild = member.guild;
    if (member.user.bot) return;

    const kickRes = await findAuditExecutor(guild, AuditLogEvent.MemberKick, member.id, 12000, true);

    if (kickRes) {
      const exec = kickRes.executor;
      if (exec.id === client.user.id) return;

      if (!isTongChu(exec)) {
        const ch = getNghiSuChannel(guild) || getExileChannel(guild) || getLogChannel(guild);
        if (ch) {
          const embed = new EmbedBuilder()
            .setTitle('⚖️ Có Người Vừa Kick Thành Viên — Tông Chủ Xem Xét')
            .setColor(0xE67E22)
            .setDescription(`**${exec}** đã kick **${member.user.tag}** (${member.id}).`)
            .addFields({ name: 'Lý do Audit Log', value: kickRes.entry.reason || 'Không có lý do' })
            .setFooter({ text: vnTime() });
          await ch.send({ content: `<@${guild.ownerId}> ⚠️ Có lệnh kick không qua Tông Chủ!`, embeds: [embed] }).catch(() => {});
        }
      }
      return;
    }

    const farewellCh = getFarewellChannel(guild);
    if (farewellCh) {
      const embed = new EmbedBuilder()
        .setTitle('🍂 MỘT KẺ NHỤC CHÍ PHI THĂNG (BỎ CHẠY)')
        .setColor(0x7F8C8D)
        .setDescription(
          `**${member.user.tag}** vừa nhục nhã phi thăng khỏi Bá Khí Tông.\n\n` +
          `Kẻ không đủ khí phách thì không trụ nổi nơi này. Đi đi, đừng ngoảnh mặt lại kẻo thiên hạ chê cười!`
        )
        .setThumbnail(member.user.displayAvatarURL())
        .setFooter({ text: 'Bá Khí Tông — Chỉ giữ người có khí phách' });
      await farewellCh.send({ embeds: [embed] }).catch(() => {});
    }
  } catch (e) {}
});

// ====== BẮT BAN NATIVE ======
client.on('guildBanAdd', async (ban) => {
  try {
    const guild = ban.guild;
    const res = await findAuditExecutor(guild, AuditLogEvent.MemberBanAdd, ban.user.id, 12000, false);
    if (!res) return;

    const exec = res.executor;
    if (exec.id === client.user.id) return;

    if (isTongChu(exec)) {
      await sendExileReport(guild, {
        target: ban.user,
        reason: res.entry.reason || 'Tông Chủ ra lệnh ban',
        action: 'BAN (Tông Chủ)', actorTag: exec.user.tag
      });
      return;
    }

    if (isProtectedMember(exec)) {
      await sendExileReport(guild, {
        target: ban.user,
        reason: res.entry.reason || 'Người có chức vụ cao ban',
        action: 'CẢNH BÁO BAN (CHỜ TÔNG CHỦ)',
        actorTag: exec.user.tag, protectedCase: true
      });
      return;
    }

    const nuke = trackAnomaly(guild, exec.id, 'ban', 2, 10000);
    const ch = getNghiSuChannel(guild) || getExileChannel(guild) || getLogChannel(guild);
    if (ch) {
      const embed = new EmbedBuilder()
        .setTitle('⚖️ Ban Thành Viên — Tông Chủ Quyết Định')
        .setColor(0xE74C3C)
        .setDescription(`**${exec}** đã ban **${ban.user.tag}** (${ban.user.id}).`)
        .addFields({ name: 'Lý do Audit Log', value: res.entry.reason || 'Không có lý do' })
        .setFooter({ text: vnTime() });

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`keepban_${ban.user.id}`).setLabel('✅ Đồng Ý (Giữ Ban)').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`undoBan_${ban.user.id}`).setLabel('↩️ Hoàn Tác (Unban)').setStyle(ButtonStyle.Danger)
      );
      await ch.send({ content: `<@${guild.ownerId}> 🚨 Có lệnh ban cần xác nhận!`, embeds: [embed], components: [row] }).catch(() => {});
    }

    if (nuke) {
      await handleAnomaly(guild, exec, 'Ban liên tiếp nhiều người trong thời gian ngắn (Nghi vấn Nuke)', true);
    }
  } catch (e) {}
});

// ====== TEMP VOICE ======
client.on('voiceStateUpdate', async (oldState, newState) => {
  try {
    const guild = newState.guild || oldState.guild;
    const member = newState.member || oldState.member;
    if (newState.channel) {
      const chName = newState.channel.name || '';
      if (member && !member.user.bot && /Tạo-Động-Phù|Tạo-Phòng|Tạo-Động/i.test(chName)) {
        if (tempVoices.has(newState.channelId)) return;
        const parent = newState.channel.parent;
        const room = await guild.channels.create({
          name: `🔊｜Động Phù của ${member.user.username}`,
          type: ChannelType.GuildVoice,
          parent: parent ? parent.id : null,
          permissionOverwrites: [
            { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.Connect] },
            { id: member.id, allow: [PermissionFlagsBits.Connect, PermissionFlagsBits.ManageChannels] },
            { id: client.user.id, allow: [PermissionFlagsBits.Connect, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.MoveMembers] }
          ]
        }).catch(() => null);
        if (room) {
          tempVoices.set(room.id, member.id);
          await member.voice.setChannel(room).catch(() => {});
        }
      }
    }
    if (oldState.channel && tempVoices.has(oldState.channel.id)) {
      const ch = oldState.channel;
      if (ch.members.size === 0) {
        tempVoices.delete(ch.id);
        await ch.delete().catch(() => {});
      }
    }
  } catch (err) { console.error('❌ LỖI TEMP VOICE:', err.message); }
});

// ====== GIÁM SÁT KÊNH ======
client.on('channelDelete', async (channel) => {
  if (!channel.guild) return;
  const res = await findAuditExecutor(channel.guild, AuditLogEvent.ChannelDelete, channel.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (isTongChu(exec)) return;

  if (isProtectedMember(exec)) {
    await sendExileReport(channel.guild, {
      target: exec.user, reason: `Xóa kênh ${channel.name}`,
      action: 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)', actorTag: 'Hệ Thống Giám Sát', protectedCase: true
    });
    return;
  }

  const anomaly = trackAnomaly(channel.guild, exec.id, 'channelDelete', 2, 10000);
  if (anomaly) await handleAnomaly(channel.guild, exec, `Xóa liên tiếp nhiều kênh (${channel.name})`, true);
  else {
    await sendExileReport(channel.guild, {
      target: exec.user, reason: `Xóa kênh ${channel.name} trái phép`,
      action: 'CẢNH BÁO XÓA KÊNH - CHỜ TÔNG CHỦ', actorTag: 'Hệ Thống Giám Sát', protectedCase: true
    });
  }
});

client.on('channelCreate', async (channel) => {
  if (!channel.guild) return;
  const res = await findAuditExecutor(channel.guild, AuditLogEvent.ChannelCreate, channel.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (isTongChu(exec)) return;

  const anomaly = trackAnomaly(channel.guild, exec.id, 'channelCreate', 4, 10000);
  if (anomaly) await handleAnomaly(channel.guild, exec, 'Tạo kênh hàng loạt bất thường', false);
});

client.on('channelUpdate', async (oldChannel, newChannel) => {
  if (!newChannel.guild) return;
  const oldPerm = JSON.stringify(oldChannel.permissionOverwrites?.cache?.map(o => o.allow.bitfield + '_' + o.deny.bitfield) || []);
  const newPerm = JSON.stringify(newChannel.permissionOverwrites?.cache?.map(o => o.allow.bitfield + '_' + o.deny.bitfield) || []);
  if (oldPerm === newPerm) return;

  const res = await findAuditExecutor(newChannel.guild, AuditLogEvent.ChannelUpdate, newChannel.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (isTongChu(exec)) return;

  await sendExileReport(newChannel.guild, {
    target: exec.user, reason: `Thay đổi quyền hạn kênh ${newChannel.name}`,
    action: isProtectedMember(exec) ? 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)' : 'CẢNH BÁO THAY ĐỔI QUYỀN KÊNH - CHỜ TÔNG CHỦ',
    actorTag: 'Hệ Thống Giám Sát', protectedCase: true
  });
});

// ====== GIÁM SÁT ROLE ======
client.on('roleDelete', async (role) => {
  const res = await findAuditExecutor(role.guild, AuditLogEvent.RoleDelete, role.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (isTongChu(exec)) return;

  if (isProtectedMember(exec)) {
    await sendExileReport(role.guild, {
      target: exec.user, reason: `Xóa role ${role.name}`,
      action: 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)', actorTag: 'Hệ Thống Giám Sát', protectedCase: true
    });
    return;
  }

  const anomaly = trackAnomaly(role.guild, exec.id, 'roleDelete', 2, 10000);
  if (anomaly) await handleAnomaly(role.guild, exec, `Xóa liên tiếp nhiều role (${role.name})`, true);
  else {
    await sendExileReport(role.guild, {
      target: exec.user, reason: `Xóa role ${role.name} trái phép`,
      action: 'CẢNH BÁO PHÁ ROLE - CHỜ TÔNG CHỦ', actorTag: 'Hệ Thống Giám Sát', protectedCase: true
    });
  }
});

client.on('roleCreate', async (role) => {
  const res = await findAuditExecutor(role.guild, AuditLogEvent.RoleCreate, role.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (isTongChu(exec)) return;

  const anomaly = trackAnomaly(role.guild, exec.id, 'roleCreate', 3, 10000);
  if (anomaly) await handleAnomaly(role.guild, exec, 'Tạo role hàng loạt bất thường', false);
});

client.on('roleUpdate', async (oldRole, newRole) => {
  const dangerous = [
    PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild,
    PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.BanMembers, PermissionFlagsBits.KickMembers
  ];
  const becameDangerous = dangerous.some(p => !oldRole.permissions.has(p) && newRole.permissions.has(p));
  if (!becameDangerous) return;

  const res = await findAuditExecutor(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;

  const safePerms = [...oldRole.permissions].filter(p => !dangerous.includes(p));
  await newRole.setPermissions(safePerms).catch(() => {});

  await sendExileReport(newRole.guild, {
    target: exec.user,
    reason: `Cố nâng quyền nguy hiểm cho role **${newRole.name}** — Đã tự động hoàn tác!`,
    action: isProtectedMember(exec) ? 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)' : 'CHẶN NÂNG QUYỀN + XỬ LÝ',
    actorTag: 'Hệ Thống Giám Sát', protectedCase: isProtectedMember(exec)
  });

  if (!isProtectedMember(exec)) {
    const anomaly = trackAnomaly(newRole.guild, exec.id, 'permEscalate', 1, 10000);
    if (anomaly) await safePunishMember(newRole.guild, exec, 'ban', `Cố nâng quyền role ${newRole.name}`, 'Hệ Thống Giám Sát');
  }
});

client.on('guildMemberUpdate', async (oldMember, newMember) => {
  try {
    const added = newMember.roles.cache.filter(r => !oldMember.roles.cache.has(r.id));
    if (!added.size) return;

    const res = await findAuditExecutor(newMember.guild, AuditLogEvent.MemberRoleUpdate, newMember.id, 12000, false);
    if (!res) return;
    const exec = res.executor;
    if (exec.id === client.user.id || isTongChu(exec)) return;

    const dangerousAdded = added.some(r =>
      r.permissions.has(PermissionFlagsBits.Administrator) ||
      /trưởng lão|hộ pháp|chấp pháp|tông chủ/i.test(r.name)
    );
    if (!dangerousAdded) return;

    for (const r of added.values()) {
      if (r.permissions.has(PermissionFlagsBits.Administrator) || /trưởng lão|hộ pháp|chấp pháp|tông chủ/i.test(r.name)) {
        await newMember.roles.remove(r).catch(() => {});
      }
    }

    await sendExileReport(newMember.guild, {
      target: exec.user,
      reason: `Cố cấp role cao (${added.map(r => r.name).join(', ')}) cho ${newMember.user.tag} trái phép`,
      action: isProtectedMember(exec) ? 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)' : 'GỠ ROLE + XỬ LÝ',
      actorTag: 'Hệ Thống Giám Sát', protectedCase: isProtectedMember(exec)
    });

    if (!isProtectedMember(exec)) {
      await safePunishMember(newMember.guild, exec, 'kick', `Cấp role cao trái phép cho ${newMember.user.tag}`, 'Hệ Thống Giám Sát');
    }
  } catch {}
});

client.on('webhooksUpdate', async (channel) => {
  try {
    const guild = channel.guild;
    const res = await findAuditExecutor(guild, AuditLogEvent.WebhookCreate, null, 10000, false);
    if (!res) return;
    const exec = res.executor;
    if (exec.id === client.user.id || isTongChu(exec)) return;

    await sendExileReport(guild, {
      target: exec.user,
      reason: `Tạo/cập nhật webhook trái phép tại ${channel}`,
      action: isProtectedMember(exec) ? 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)' : 'XÓA WEBHOOK + XỬ LÝ',
      actorTag: 'Hệ Thống Giám Sát', protectedCase: isProtectedMember(exec)
    });

    if (!isProtectedMember(exec)) {
      const hooks = await channel.fetchWebhooks().catch(() => null);
      if (hooks) {
        for (const wh of hooks.values()) {
          if (wh.owner?.id === exec.id) await wh.delete('Webhook trái phép').catch(() => {});
        }
      }
      await safePunishMember(guild, exec, 'kick', 'Tạo webhook trái phép', 'Hệ Thống Giám Sát');
    }
  } catch {}
});

// ====== XỬ LÝ TIN NHẮN (PHÒNG THỦ) ======
client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild) return;
  await handleMessageDefense(message);
});

// ====== XỬ LÝ LỆNH & NÚT ======
client.on('interactionCreate', async (interaction) => {
  if (interaction.isButton()) {
    const id = interaction.customId;

    if (id.startsWith('modapprove_') || id.startsWith('modreject_')) {
      if (!isTongChu(interaction.member)) {
        return interaction.reply({ content: '🩸 Chỉ **Tông Chủ** mới được phê duyệt!', ephemeral: true });
      }
      const reqId = id.split('_')[1];
      const req = pendingModActions.get(reqId);
      if (!req) return interaction.reply({ content: 'Yêu cầu đã hết hạn hoặc đã xử lý.', ephemeral: true });

      if (id.startsWith('modapprove_')) {
        let done = false;
        if (req.type === 'kick') {
          const tm = await interaction.guild.members.fetch(req.targetId).catch(() => null);
          if (tm && tm.kickable && !isProtectedMember(tm)) {
            await tm.kick(req.reason).catch(() => {});
            done = true;
          }
        } else {
          await interaction.guild.members.ban(req.targetId, { reason: req.reason }).catch(() => {});
          done = true;
        }

        pendingModActions.delete(reqId);
        await interaction.update({ content: `✅ Tông Chủ đã duyệt ${req.type === 'kick' ? 'KICK' : 'BAN'} <@${req.targetId}>.`, components: [] });

        if (done) {
          await sendExileReport(interaction.guild, {
            target: { tag: req.targetTag || req.targetId, id: req.targetId },
            reason: req.reason,
            action: `${req.type.toUpperCase()} (Tông Chủ duyệt - đề xuất bởi <@${req.executorId}>)`,
            actorTag: interaction.user.tag
          });
        }
      } else {
        pendingModActions.delete(reqId);
        await interaction.update({ content: `❌ Tông Chủ đã bác bỏ đề xuất.`, components: [] });
      }
      return;
    }

    if (id.startsWith('keepban_') || id.startsWith('undoBan_')) {
      if (!isTongChu(interaction.member)) {
        return interaction.reply({ content: '🩸 Chỉ **Tông Chủ** mới được quyết định!', ephemeral: true });
      }
      const targetId = id.split('_')[1];
      if (id.startsWith('undoBan_')) {
        await interaction.guild.members.unban(targetId, 'Tông Chủ hoàn tác ban').catch(() => {});
        await interaction.update({ content: `↩️ Tông Chủ đã hoàn tác ban cho <@${targetId}>!`, components: [] });
      } else {
        await interaction.update({ content: `✅ Tông Chủ xác nhận giữ lệnh ban <@${targetId}>.`, components: [] });
      }
      return;
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;
  const cmd = interaction.commandName;
  const tongChu = isTongChu(interaction.member);
  const callerHoPhap = isHoPhap(interaction.member);

  if (cmd === 'help') {
    const embed = new EmbedBuilder()
      .setTitle('🐉 HỆ THỐNG BÁ KHÍ — HƯỚNG DẪN')
      .setColor(0xE74C3C)
      .setDescription('Hệ Thống Bá Khí — canh gác & phòng thủ 24/7 của Bá Khí Tông.')
      .addFields(
        { name: 'Phòng thủ', value: 'Chống spam, raid, bot lạ, spawn ảnh ở `#ngoại-đạo`, nuke kênh/role/quyền.' },
        { name: 'Kỷ luật', value: 'Hộ Pháp `/kick` `/ban` phải chờ Tông Chủ duyệt trong `#nghị-sự`.' },
        { name: 'An toàn', value: 'Role Trưởng Lão trở lên không bị tự động xử lý.' },
        { name: 'Xem mẫu', value: '`/xem-mau` để xem trước tin chào mừng / phi thăng / trục xuất.' }
      );
    return interaction.reply({ embeds: [embed], ephemeral: true });
  }

  if (cmd === 'ping') return interaction.reply(`🏓 Pong! Độ trễ: **${client.ws.ping}ms**`);

  if (cmd === 'serverinfo') {
    const g = interaction.guild;
    const embed = new EmbedBuilder()
      .setTitle(`🏯 ${g.name}`).setColor(0xE74C3C).setThumbnail(g.iconURL())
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
    const embed = new EmbedBuilder()
      .setTitle(`📜 Hồ Sơ: ${target.username}`).setColor(0xE74C3C).setThumbnail(target.displayAvatarURL())
      .addFields(
        { name: 'Tên hiển thị', value: `${member.displayName}`, inline: true },
        { name: 'Tham gia', value: member.joinedAt ? member.joinedAt.toLocaleDateString('vi-VN') : 'Không rõ', inline: true }
      );
    return interaction.reply({ embeds: [embed] });
  }

  if (cmd === 'homnay') {
    const now = new Date(Date.now() + 7 * 3600 * 1000);
    const days = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
    const embed = new EmbedBuilder()
      .setTitle('📅 Khí Trời Hôm Nay').setColor(0xE74C3C)
      .setDescription(`**${days[now.getUTCDay()]}**, **${String(now.getUTCDate()).padStart(2,'0')}/${String(now.getUTCMonth()+1).padStart(2,'0')}/${now.getUTCFullYear()}**\nGiờ VN: **${String(now.getUTCHours()).padStart(2,'0')}:${String(now.getUTCMinutes()).padStart(2,'0')}**`);
    return interaction.reply({ embeds: [embed] });
  }

  if (cmd === 'poll') {
    const nd = interaction.options.getString('noidung');
    const embed = new EmbedBuilder().setTitle('📊 Bình Chọn Tông Môn').setColor(0xE74C3C).setDescription(nd);
    const msg = await interaction.reply({ embeds: [embed], fetchReply: true });
    await msg.react('👍'); await msg.react('👎');
    return;
  }

  if (cmd === 'xem-mau') {
    if (!tongChu) return interaction.reply({ content: '🩸 Chỉ Tông Chủ mới được xem mẫu!', ephemeral: true });
    const loai = interaction.options.getString('loai');
    const fakeUser = interaction.user;
    let embed;

    if (loai === 'welcome') {
      embed = new EmbedBuilder()
        .setTitle('🐉 BÁ KHÍ TÔNG NGHÊNH ĐÓN TÂN ĐỆ TỬ')
        .setColor(0xE74C3C)
        .setDescription(`Lại thêm một tiểu bối bước chân vào **Bá Khí Tông**: ${fakeUser}!\n\nNgươi đã được ban role **Tiểu bối**.\nHãy vào kênh bàn trà giới thiệu bản thân để chứng minh khí phách, đừng để bản hệ thống khinh thường!`)
        .setThumbnail(fakeUser.displayAvatarURL())
        .setFooter({ text: 'Không tu đạo, tu khí phách — Bá Khí Tông' });
    } else if (loai === 'farewell') {
      embed = new EmbedBuilder()
        .setTitle('🍂 MỘT KẺ NHỤC CHÍ PHI THĂNG (BỎ CHẠY)')
        .setColor(0x7F8C8D)
        .setDescription(`**${fakeUser.tag}** vừa nhục nhã phi thăng khỏi Bá Khí Tông.\n\nKẻ không đủ khí phách thì không trụ nổi nơi này. Đi đi, đừng ngoảnh mặt lại kẻo thiên hạ chê cười!`)
        .setThumbnail(fakeUser.displayAvatarURL())
        .setFooter({ text: 'Bá Khí Tông — Chỉ giữ người có khí phách' });
    } else {
      embed = new EmbedBuilder()
        .setColor(0xE74C3C)
        .setTitle('🚫 THIÊN ĐẠO TRỤC XUẤT')
        .setDescription(`Thiên đạo lẫn cả toàn tông đã thấy sự bẩn bửa, súc sinh của bạn.\n\n**Kẻ phạm tội:** ${fakeUser.tag} (${fakeUser.id})\n**Tội trạng:** Spawn ảnh bẩn tại Ngoại Đạo\n\nNgươi đã bị trời đất phế căn cơ, tước bỏ mọi tư cách đệ tử Bá Khí Tông và **CÚT ĐI**!`)
        .addFields(
          { name: 'Hình phạt', value: 'BAN (Trục xuất vĩnh viễn)', inline: true },
          { name: 'Người thực thi', value: 'Hệ Thống Bá Khí', inline: true }
        )
        .setTimestamp()
        .setFooter({ text: `Mẫu xem trước • ${vnTime()}` });
    }
    return interaction.reply({ embeds: [embed], ephemeral: true });
  }

  if (cmd === 'clear') {
    if (!tongChu) return interaction.reply({ content: '🩸 Chỉ **Tông Chủ đại nhân** mới có quyền này!', ephemeral: true });
    const n = interaction.options.getInteger('soluong');
    await interaction.channel.bulkDelete(n, true).catch(() => {});
    return interaction.reply({ content: `🧹 Tông Chủ đại nhân đã dọn ${n} tin nhắn!`, ephemeral: true });
  }

  if (cmd === 'kick') {
    const user = interaction.options.getUser('user');
    const lydo = interaction.options.getString('lydo') || 'Không có lý do';

    if (!tongChu) {
      if (!callerHoPhap) return interaction.reply({ content: '🩸 Chỉ **Tông Chủ** hoặc **Hộ Pháp** mới được dùng lệnh này!', ephemeral: true });
      await interaction.deferReply({ ephemeral: true });
      const id = `${Date.now()}_${Math.floor(Math.random() * 9999)}`;
      pendingModActions.set(id, { type: 'kick', executorId: interaction.user.id, targetId: user.id, targetTag: user.tag, reason: lydo });
      const ch = getNghiSuChannel(interaction.guild) || getExileChannel(interaction.guild);
      if (!ch) return interaction.editReply('⚠️ Không tìm thấy kênh `#nghị-sự` hoặc `#trục-xuất`.');
      const embed = new EmbedBuilder()
        .setTitle('⚖️ Đề Xuất KICK — Chờ Tông Chủ Phê Duyệt')
        .setColor(0xE67E22)
        .setDescription(`**Hộ Pháp** <@${interaction.user.id}> đề xuất kick <@${user.id}>.`)
        .addFields({ name: 'Đối tượng', value: `${user.tag} (${user.id})`, inline: true }, { name: 'Lý do', value: lydo })
        .setFooter({ text: `Mã: ${id} • ${vnTime()}` });
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`modapprove_${id}`).setLabel('✅ Tông Chủ Duyệt').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`modreject_${id}`).setLabel('❌ Bác Bỏ').setStyle(ButtonStyle.Danger)
      );
      await ch.send({ content: `<@${interaction.guild.ownerId}> cần phê duyệt!`, embeds: [embed], components: [row] }).catch(() => {});
      return interaction.editReply('⏳ Đã gửi đề xuất KICK chờ **Tông Chủ** duyệt.');
    }

    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (!member) return interaction.reply({ content: '❌ Không tìm thấy thành viên!', ephemeral: true });
    if (isProtectedMember(member)) return interaction.reply({ content: '⚠️ Không thể tự động kick người thuộc diện bảo vệ (Trưởng Lão trở lên)!', ephemeral: true });
    if (!member.kickable) return interaction.reply({ content: '❌ Không thể kick người này!', ephemeral: true });

    await member.kick(lydo).catch(() => {});
    await sendExileReport(interaction.guild, { target: user, reason: lydo, action: 'KICK (Tông Chủ)', actorTag: interaction.user.tag });
    return interaction.reply(`⚔️ Đã kick **${user.tag}** | Lý do: ${lydo}`);
  }

  if (cmd === 'ban') {
    const user = interaction.options.getUser('user');
    const lydo = interaction.options.getString('lydo') || 'Không có lý do';

    if (!tongChu) {
      if (!callerHoPhap) return interaction.reply({ content: '🩸 Chỉ **Tông Chủ** hoặc **Hộ Pháp** mới được dùng lệnh này!', ephemeral: true });
      await interaction.deferReply({ ephemeral: true });
      const id = `${Date.now()}_${Math.floor(Math.random() * 9999)}`;
      pendingModActions.set(id, { type: 'ban', executorId: interaction.user.id, targetId: user.id, targetTag: user.tag, reason: lydo });
      const ch = getNghiSuChannel(interaction.guild) || getExileChannel(interaction.guild);
      if (!ch) return interaction.editReply('⚠️ Không tìm thấy kênh `#nghị-sự` hoặc `#trục-xuất`.');
      const embed = new EmbedBuilder()
        .setTitle('⚖️ Đề Xuất BAN — Chờ Tông Chủ Phê Duyệt')
        .setColor(0xE67E22)
        .setDescription(`**Hộ Pháp** <@${interaction.user.id}> đề xuất ban <@${user.id}>.`)
        .addFields({ name: 'Đối tượng', value: `${user.tag} (${user.id})`, inline: true }, { name: 'Lý do', value: lydo })
        .setFooter({ text: `Mã: ${id} • ${vnTime()}` });
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`modapprove_${id}`).setLabel('✅ Tông Chủ Duyệt').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`modreject_${id}`).setLabel('❌ Bác Bỏ').setStyle(ButtonStyle.Danger)
      );
      await ch.send({ content: `<@${interaction.guild.ownerId}> cần phê duyệt!`, embeds: [embed], components: [row] }).catch(() => {});
      return interaction.editReply('⏳ Đã gửi đề xuất BAN chờ **Tông Chủ** duyệt.');
    }

    await interaction.guild.members.ban(user.id, { reason: lydo }).catch(() => {});
    await sendExileReport(interaction.guild, { target: user, reason: lydo, action: 'BAN (Tông Chủ)', actorTag: interaction.user.tag });
    return interaction.reply(`🩸 Đã ban **${user.tag}** | Lý do: ${lydo}`);
  }

  if (cmd === 'timeout') {
    const user = interaction.options.getUser('user');
    const phut = interaction.options.getInteger('phut');
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (!member) return interaction.reply({ content: '❌ Không tìm thấy thành viên!', ephemeral: true });
    if (isProtectedMember(member)) return interaction.reply({ content: '⚠️ Không thể tự động timeout người thuộc diện bảo vệ!', ephemeral: true });
    if (member.moderatable) await member.timeout(phut * 60 * 1000).catch(() => {});
    return interaction.reply(`🔇 Đã cấm chat **${user.tag}** trong ${phut} phút.`);
  }

  if (cmd === 'slowmode') {
    const giay = interaction.options.getInteger('giay');
    await interaction.channel.setRateLimitPerUser(giay).catch(() => {});
    return interaction.reply(`🐢 Slowmode: **${giay}s**.`);
  }

  if (cmd === 'say') {
    const nd = interaction.options.getString('noidung');
    await interaction.channel.send(nd).catch(() => {});
    return interaction.reply({ content: '✅ Đã gửi.', ephemeral: true });
  }

  if (cmd === 'setupstats') {
    await interaction.deferReply({ ephemeral: true });
    await updateStats();
    return interaction.editReply('✅ Đã cập nhật kênh thống kê.');
  }

  if (cmd === 'caidat-vaitro') {
    await interaction.deferReply({ ephemeral: true });
    const guild = interaction.guild;
    await createMissingRoles(guild);
    await ensureBotAccess(guild);
    await enforceInternalSecurity(guild);
    return interaction.editReply('✅ Đã tạo role còn thiếu, cấp quyền kênh cho bot và khóa an ninh khu Trưởng Lão Đường!');
  }
});

client.login(process.env.TOKEN);
