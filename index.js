const {
  Client, GatewayIntentBits, SlashCommandBuilder, EmbedBuilder,
  ChannelType, PermissionFlagsBits, ActionRowBuilder, ButtonBuilder,
  ButtonStyle, ActivityType, AttachmentBuilder, AuditLogEvent
} = require('discord.js');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const express = require('express');

// ====== KEEP-ALIVE 24/7 ======
const app = express();
app.get('/', (req, res) => res.send('🐉 Hệ Thống Bá Khí đang vận công 24/7!'));
app.listen(process.env.PORT || 3000, () => console.log('Web keep-alive đã chạy'));

// ====== CẤU HÌNH ======
const GUILD_ID = process.env.GUILD_ID;
const AI_CHANNEL_ID = process.env.AI_CHANNEL_ID || null;
const MEMORY_CHANNEL_ID = process.env.MEMORY_CHANNEL_ID || null;
const LEARN_EVERY = parseInt(process.env.LEARN_EVERY || '2', 10);
const LOG_KEYWORD = 'nhật-ký-tông';
const WELCOME_ROLE_KEYWORD = 'tiểu bối';
const ANCHOR_KEYWORD = 'tạp vụ nha đầu ngốc';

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
const HO_PHAP_PERMS = [
  ...BASE_PERMS,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ModerateMembers
];

const ROLE_TIERS = [
  { level: 3, keywords: ['tông chủ', 'phó tông chủ'], title: 'Tông Chủ / Phó Tông Chủ đại nhân' },
  { level: 2, keywords: ['trưởng lão'], title: 'Trưởng Lão đại nhân' },
  { level: 1, keywords: ['hộ pháp', 'chấp pháp', 'bá khí vệ', 'chấp sự'], title: 'Hộ Pháp / Chấp Pháp đại nhân' }
];

const ROLE_TEMPLATES = [
  { key: 'truongLao', keyword: 'trưởng lão', name: '📜 Trưởng Lão', color: 0x9B59B6, hoist: true, perms: BASE_PERMS },
  { key: 'hoPhap', keyword: 'hộ pháp', name: '🛡️ Hộ Pháp', color: 0x3498DB, hoist: true, perms: HO_PHAP_PERMS },
  { key: 'suThuc', keyword: 'sư thúc', name: '🧙 Sư thúc', color: 0x1ABC9C, hoist: true, perms: BASE_PERMS },
  { key: 'tieuBoi', keyword: 'tiểu bối', name: 'Tiểu bối', color: 0x95A5A6, hoist: true, perms: BASE_PERMS },
  { key: 'baKhiVe', keyword: 'bá khí vệ', name: 'Bá Khí Vệ', color: 0x7F8C8D, hoist: false, perms: BASE_PERMS },
  { key: 'danSu', keyword: 'đan sư', name: 'Đan Sư', color: 0x7F8C8D, hoist: false, perms: BASE_PERMS },
  { key: 'kiemTu', keyword: 'kiếm tu', name: 'Kiếm Tu', color: 0x7F8C8D, hoist: false, perms: BASE_PERMS },
  { key: 'phuTu', keyword: 'phù tu', name: 'Phù Tu', color: 0x7F8C8D, hoist: false, perms: BASE_PERMS },
  { key: 'linhSungSu', keyword: 'linh sủng sư', name: 'Linh Sủng Sư', color: 0x7F8C8D, hoist: false, perms: BASE_PERMS }
];

// ====== TRẠNG THÁI ======
let genAI = null;
if (process.env.GEMINI_API_KEY) {
  genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  console.log('✅ Đã khởi tạo Gemini AI!');
}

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

const tempVoices = new Map();
const spamMap = new Map();
const recentContentMap = new Map();
const warnMap = new Map();
const activeSessions = new Map();
const pendingModActions = new Map();
const recentAuditCache = new Set();
let raidJoins = [];
let raidModeUntil = 0;

let memoryStore = { users: {}, globalRules: [] };
let memoryChannel = null;
let memoryMessage = null;
let saveTimer = null;

// ====== TIỆN ÍCH ======
function vnTime(date = new Date()) {
  const d = new Date(date.getTime() + 7 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} - ${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
}

function formatMentions(text, message) {
  return (text || '').replace(/<@!?(\d+)>/g, (match, id) => {
    const u = message?.mentions?.users?.get(id);
    return u ? `@${u.globalName || u.username}` : match;
  }).trim();
}

function isTongChu(member) {
  if (!member) return false;
  if (member.id === member.guild.ownerId) return true;
  return member.roles.cache.some(r => r.name.toLowerCase().includes('tông chủ'));
}

function getUserTier(member) {
  if (!member) return { level: 0, title: 'Khách' };
  if (member.id === member.guild.ownerId) return { level: 4, title: 'Chủ server / Tông Chủ tối cao' };
  const names = member.roles.cache.map(r => r.name.toLowerCase());
  let best = { level: 0, title: 'Tiểu bối / đệ tử thường' };
  for (const t of ROLE_TIERS) {
    if (t.keywords.some(k => names.some(n => n.includes(k))) && t.level > best.level) best = t;
  }
  return best;
}

function getBotAnchor(guild) {
  const anchor = guild.roles.cache.find(r => r.name.toLowerCase().includes(ANCHOR_KEYWORD));
  if (anchor) return anchor;
  const highest = guild.members.me?.roles?.highest;
  return highest && highest.id !== guild.id ? highest : null;
}

function getLogChannel(guild) {
  return guild?.channels?.cache?.find(c =>
    c.type === ChannelType.GuildText && (
      c.name.toLowerCase().includes(LOG_KEYWORD) ||
      c.name.toLowerCase().includes('nhật-ký') ||
      c.name.toLowerCase().includes('audit-log')
    )
  );
}

function getNghiSuChannel(guild) {
  return guild?.channels?.cache?.find(c =>
    c.type === ChannelType.GuildText && (c.name.toLowerCase().includes('nghị-sự') || c.name.toLowerCase().includes('nghi-su'))
  );
}

function summarizePerms(perms) {
  if (!perms) return '(không có)';
  const map = {
    Administrator: 'Quản trị viên', ManageGuild: 'Quản lý máy chủ', ManageRoles: 'Quản lý vai trò',
    ManageChannels: 'Quản lý kênh', ManageMessages: 'Quản lý tin nhắn', KickMembers: 'Trục xuất',
    BanMembers: 'Cấm thành viên', ModerateMembers: 'Cấm chat tạm thời', ViewAuditLog: 'Xem nhật ký',
    ManageWebhooks: 'Quản lý webhook', MentionEveryone: 'Tag @everyone'
  };
  return Object.entries(map).filter(([k]) => perms.has?.(k)).map(([, v]) => v).join(', ') || '(quyền cơ bản)';
}

function canAssignRole(guild, role) {
  if (!role || role.managed) return { ok: false, reason: 'Role không hợp lệ hoặc là role tích hợp.' };
  const anchor = getBotAnchor(guild);
  if (!anchor) return { ok: false, reason: 'Không tìm thấy role bot.' };
  if (role.position >= anchor.position) return { ok: false, reason: `Role ${role.name} nằm trên hoặc ngang role bot.` };
  return { ok: true };
}

function isHighAuthority(member) {
  if (!member) return false;
  if (member.id === member.guild.ownerId) return true;
  if (member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageGuild) ||
      member.permissions.has(PermissionFlagsBits.ManageRoles) ||
      member.permissions.has(PermissionFlagsBits.ManageChannels)) return true;
  return getUserTier(member).level >= 1;
}

async function sendAuditLog(guild, { title, description, fields = [], color = 0xE67E22, critical = false, executorId = null }) {
  try {
    const ch = getLogChannel(guild) || getNghiSuChannel(guild);
    if (!ch) return;
    const embed = new EmbedBuilder()
      .setTitle(title)
      .setColor(color)
      .setDescription(description || null)
      .setTimestamp();
    if (fields.length) embed.addFields(fields.filter(Boolean).slice(0, 25));
    embed.setFooter({ text: `Nhật Ký Tông Môn • ${vnTime()}` });

    const content = critical && guild.ownerId && executorId !== guild.ownerId
      ? `<@${guild.ownerId}> 🚨 Cảnh báo quan trọng!`
      : undefined;
    await ch.send({ content, embeds: [embed] }).catch(() => {});
  } catch (e) { console.error('Lỗi sendAuditLog:', e.message); }
}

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

// ====== PHÒNG THỦ: CHỐNG SPAM ======
async function warnUser(member, channel, reason) {
  const now = Date.now();
  const rec = warnMap.get(member.id) || { count: 0, first: now };
  if (now - rec.first > 60000) { rec.count = 0; rec.first = now; }
  rec.count++;
  warnMap.set(member.id, rec);

  channel.send(`${member}, ${reason} (Cảnh báo ${rec.count}/2)`)
    .then(m => setTimeout(() => m.delete().catch(() => {}), 5000)).catch(() => {});

  if (rec.count >= 2) {
    if (member.moderatable) await member.timeout(10 * 60 * 1000, reason).catch(() => {});
    warnMap.delete(member.id);
    await sendAuditLog(member.guild, {
      title: '🔇 Tự Động Cấm Chat (Chống Spam)',
      description: `**${member.user.tag}** bị cấm chat 10 phút do tái phạm: ${reason}`,
      color: 0xE67E22
    });
  }
}

async function handleDefenseMessage(message) {
  if (!message.guild || message.author.bot) return false;
  const member = message.member;
  if (!member || isTongChu(member)) return false;

  const content = message.content || '';
  if (!content) return false;
  const now = Date.now();
  const channel = message.channel;
  const tier = getUserTier(member);

  // Link / invite
  if (/(https?:\/\/|discord\.gg|discord\.com\/invite)/i.test(content) &&
      !member.permissions.has(PermissionFlagsBits.ManageMessages) && tier.level < 1) {
    await message.delete().catch(() => {});
    await warnUser(member, channel, 'Không được gửi link/invite khi chưa được phép!');
    return true;
  }

  // Tag @everyone / @here
  if (message.mentions.everyone && !member.permissions.has(PermissionFlagsBits.MentionEveryone)) {
    await message.delete().catch(() => {});
    await warnUser(member, channel, 'Không được tag @everyone/@here!');
    return true;
  }

  // Tag quá nhiều người
  if (message.mentions.users.size + message.mentions.roles.size > 5) {
    await message.delete().catch(() => {});
    await warnUser(member, channel, 'Tag quá nhiều người!');
    return true;
  }

  // Flood
  const arr = (spamMap.get(member.id) || []).filter(t => now - t < 7000);
  arr.push(now);
  spamMap.set(member.id, arr);
  if (arr.length >= 5) {
    await message.delete().catch(() => {});
    await warnUser(member, channel, 'Spam tin nhắn quá nhanh!');
    return true;
  }

  // Lặp nội dung
  if (content.length >= 3) {
    const rec = recentContentMap.get(member.id) || { content: '', ts: [] };
    const ts = rec.ts.filter(t => now - t < 15000);
    if (rec.content === content) ts.push(now);
    else { rec.content = content; ts.length = 0; ts.push(now); }
    rec.ts = ts;
    recentContentMap.set(member.id, rec);
    if (recentContentMap.size > 500) recentContentMap.clear();
    if (ts.length >= 3) {
      await message.delete().catch(() => {});
      await warnUser(member, channel, 'Spam nội dung lặp lại!');
      return true;
    }
  }

  // Viết hoa toàn bộ
  if (content.length >= 15 && content === content.toUpperCase() && /[A-Z]{10,}/.test(content)) {
    await message.delete().catch(() => {});
   
