const {
  Client, GatewayIntentBits, SlashCommandBuilder, EmbedBuilder,
  ChannelType, PermissionFlagsBits, ActionRowBuilder, ButtonBuilder,
  ButtonStyle, ActivityType, AttachmentBuilder, AuditLogEvent
} = require('discord.js');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const express = require('express');

// ====== WEB KEEP-ALIVE 24/7 ======
const app = express();
app.get('/', (req, res) => res.send('🐉 Hệ Thống Bá Khí đang vận công 24/7!'));
const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Web keep-alive cổng ${port}`));

// ====== KHỞI TẠO AI GEMINI ======
let genAI = null;
if (process.env.GEMINI_API_KEY) {
  genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  console.log('✅ Đã khởi tạo Gemini AI!');
} else {
  console.log('⚠️ Chưa có GEMINI_API_KEY, bot sẽ chạy không có AI.');
}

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

const GUILD_ID = process.env.GUILD_ID;
const AI_CHANNEL_ID = process.env.AI_CHANNEL_ID || null;
const MEMORY_CHANNEL_ID = process.env.MEMORY_CHANNEL_ID || null;
const LOG_CHANNEL_KEYWORD = 'nhật-ký-tông';
const WELCOME_ROLE_KEYWORD = 'tiểu bối';
const ANCHOR_ROLE_KEYWORD = 'tạp vụ nha đầu ngốc';
const LEARN_EVERY = parseInt(process.env.LEARN_EVERY || '2', 10);

const tempVoices = new Map();
const spamMap = new Map();
const activeSessions = new Map();
const recentLogCache = new Set();
const pendingModActions = new Map(); // id -> { type, executorId, targetId, reason }

// ====== BỘ NHỚ DÀI HẠN ======
let memoryStore = { users: {}, globalRules: [] };
let memoryChannel = null;
let memoryMessage = null;
let saveTimer = null;

// ====== BẢNG CẤP BẬC CHỨC VỤ ======
const ROLE_TIERS = [
  { level: 3, keywords: ['tông chủ', 'phó tông chủ'], title: 'Tông Chủ / Phó Tông Chủ đại nhân' },
  { level: 2, keywords: ['trưởng lão'], title: 'Trưởng Lão đại nhân' },
  { level: 1, keywords: ['chấp pháp', 'hộ pháp', 'bá khí vệ', 'chấp sự'], title: 'Chấp Pháp / Hộ Pháp / Bá Khí Vệ đại nhân' }
];

// ====== DANH SÁCH LỆNH ======
const commands = [
  new SlashCommandBuilder().setName('help').setDescription('Hướng dẫn sử dụng Hệ Thống Bá Khí'),
  new SlashCommandBuilder().setName('ping').setDescription('Kiểm tra tốc độ hệ thống'),
  new SlashCommandBuilder().setName('serverinfo').setDescription('Thông tin server Bá Khí Tông'),
  new SlashCommandBuilder().setName('userinfo').setDescription('Thông tin thành viên').addUserOption(o => o.setName('user').setDescription('Chọn người').setRequired(false)),
  new SlashCommandBuilder().setName('homnay').setDescription('Xem ngày giờ Việt Nam hôm nay'),
  new SlashCommandBuilder().setName('poll').setDescription('Tạo bình chọn').addStringOption(o => o.setName('noidung').setDescription('Nội dung bình chọn').setRequired(true)),
  new SlashCommandBuilder().setName('botmemory').setDescription('Xem trí nhớ bot (Admin)').setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption(o => o.setName('user').setDescription('Xem trí nhớ về người này').setRequired(false)),
  new SlashCommandBuilder().setName('caidat-vaitro').setDescription('Tạo/cập nhật role và phân quyền hệ thống (Admin)').setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('setuprole').setDescription('Tạo bảng nút nhận role (Admin)').setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('setupstats').setDescription('Tạo/cập nhật kênh thống kê (Admin)').setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('clear').setDescription('Xóa tin nhắn (Chỉ Tông Chủ)')
    .addIntegerOption(o => o.setName('soluong').setDescription('Số tin nhắn (1-100)').setRequired(true).setMinValue(1).setMaxValue(100)),
  new SlashCommandBuilder().setName('kick').setDescription('Kick thành viên (Mod / Hộ Pháp cần Tông Chủ duyệt)').setDefaultMemberPermissions(PermissionFlagsBits.KickMembers)
    .addUserOption(o => o.setName('user').setDescription('Người bị kick').setRequired(true))
    .addStringOption(o => o.setName('lydo').setDescription('Lý do').setRequired(false)),
  new SlashCommandBuilder().setName('ban').setDescription('Ban thành viên (Mod / Hộ Pháp cần Tông Chủ duyệt)').setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
    .addUserOption(o => o.setName('user').setDescription('Người bị ban').setRequired(true))
    .addStringOption(o => o.setName('lydo').setDescription('Lý do').setRequired(false)),
  new SlashCommandBuilder().setName('timeout').setDescription('Cấm chat tạm thời (Mod)').setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption(o => o.setName('user').setDescription('Người bị phạt').setRequired(true))
    .addIntegerOption(o => o.setName('phut').setDescription('Số phút').setRequired(true).setMinValue(1).setMaxValue(10080)),
  new SlashCommandBuilder().setName('slowmode').setDescription('Đặt slowmode kênh (Mod)').setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .addIntegerOption(o => o.setName('giay').setDescription('Giây (0 tắt)').setRequired(true).setMinValue(0).setMaxValue(21600)),
  new SlashCommandBuilder().setName('say').setDescription('Hệ thống nói thay (Admin)').setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption(o => o.setName('noidung').setDescription('Nội dung').setRequired(true)),
].map(c => c.toJSON());

// ====== TIỆN ÍCH ======
function vnTimeString(date = new Date()) {
  const vn = new Date(date.getTime() + 7 * 3600 * 1000);
  const dd = String(vn.getUTCDate()).padStart(2, '0');
  const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = vn.getUTCFullYear();
  const hh = String(vn.getUTCHours()).padStart(2, '0');
  const mi = String(vn.getUTCMinutes()).padStart(2, '0');
  const ss = String(vn.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mi}:${ss} - ${dd}/${mm}/${yyyy}`;
}

function formatMentionsForAI(text, message) {
  return (text || '').replace(/<@!?(\d+)>/g, (match, id) => {
    const user = message?.mentions?.users?.get(id);
    if (user) return `@${user.globalName || user.username}`;
    return match;
  }).trim();
}

// ====== KIỂM TRA QUYỀN TÔNG CHỦ ======
function isTongChuMember(member) {
  if (!member) return false;
  if (member.id === member.guild.ownerId) return true;
  return member.roles.cache.some(r => r.name.toLowerCase().includes('tông chủ'));
}

// ====== NHẬT KÝ ======
function getLogChannel(guild) {
  if (!guild) return null;
  return guild.channels.cache.find(c =>
    c.type === ChannelType.GuildText && (
      c.name.toLowerCase().includes(LOG_CHANNEL_KEYWORD) ||
      c.name.toLowerCase().includes('nhật-ký-quản-trị') ||
      c.name.toLowerCase().includes('nhật-ký') ||
      c.name.toLowerCase().includes('audit-log')
    )
  );
}

async function sendAuditLog(guild, { title, description, fields = [], color = 0xE67E22, critical = false, executorId = null }) {
  try {
    const ch = getLogChannel(guild);
    if (!ch) return;
    const embed = new EmbedBuilder()
      .setTitle(title)
      .setColor(color)
      .setDescription(description || null)
      .setTimestamp();

    if (fields.length) embed.addFields(fields.filter(Boolean).slice(0, 25));
    embed.setFooter({ text: `Nhật Ký Tông Môn • ${vnTimeString()}` });

    let content = undefined;
    if (critical && guild.ownerId && executorId !== guild.ownerId) {
      content = `<@${guild.ownerId}> 🚨 Có thay đổi quan trọng trong tông môn!`;
    }
    await ch.send({ content, embeds: [embed] }).catch(() => {});
  } catch (e) { console.error('Lỗi sendAuditLog:', e.message); }
}

async function findAuditExecutor(guild, type, targetId, withinMs = 12000) {
  try {
    const logs = await guild.fetchAuditLogs({ limit: 8, type });
    const now = Date.now();
    const entry = logs.entries.find(e => (!targetId || e.targetId === targetId) && (now - e.createdTimestamp) <= withinMs);
    if (!entry || !entry.executorId) return null;
    if (recentLogCache.has(`${type}_${entry.id}`)) return null;
    recentLogCache.add(`${type}_${entry.id}`);
    if (recentLogCache.size > 200) recentLogCache.delete(recentLogCache.values().next().value);
    const executor = await guild.members.fetch(entry.executorId).catch(() => null);
    if (!executor || executor.user.bot) return null;
    return { executor, entry };
  } catch (e) { return null; }
}

function isHighAuthority(member) {
  if (!member) return false;
  if (member.id === member.guild.ownerId) return true;
  if (member.permissions.has(PermissionFlagsBits.Administrator) || member.permissions.has(PermissionFlagsBits.ManageGuild) || member.permissions.has(PermissionFlagsBits.ManageRoles)) return true;
  return getUserTier(member).level >= 1;
}

function summarizePermissions(perms) {
  if (!perms) return '(không có)';
  const flags = [];
  const map = {
    Administrator: 'Quản trị viên', ManageGuild: 'Quản lý máy chủ', ManageRoles: 'Quản lý vai trò',
    ManageChannels: 'Quản lý kênh', ManageMessages: 'Quản lý tin nhắn', KickMembers: 'Trục xuất',
    BanMembers: 'Cấm thành viên', ModerateMembers: 'Cấm chat tạm thời', ViewAuditLog: 'Xem nhật ký',
    ManageWebhooks: 'Quản lý webhook', MentionEveryone: 'Tag @everyone'
  };
  for (const [k, v] of Object.entries(map)) if (perms.has && perms.has(k)) flags.push(v);
  return flags.length ? flags.join(', ') : '(quyền cơ bản)';
}

// ====== TẠO / CHỈNH ROLE & QUYỀN TỰ ĐỘNG ======
async function ensureRole(guild, { keyword, name, color, permissions = [], hoist = true }) {
  let role = guild.roles.cache.find(r => r.name.toLowerCase().includes(keyword.toLowerCase()));
  if (!role) {
    role = await guild.roles.create({ name, color, hoist, permissions: [] }).catch(() => null);
  } else {
    if (role.name !== name || role.hexColor !== color) {
      await role.edit({ name, color, hoist }).catch(() => {});
    }
  }
  if (!role) return null;

  try {
    await role.setPermissions(permissions);
  } catch (e) {
    console.log(`⚠️ Không thể chỉnh quyền role ${role.name}:`, e.message);
  }
  return role;
}

async function setupRolesAndPermissions(guild) {
  try {
    console.log('🛠️ Đang thiết lập role & quyền hệ thống Bá Khí Tông...');
    const everyone = guild.roles.everyone;

    // 1. Role Bot: ⚙️ Hệ Thống Bá Khí
    let botRole = guild.roles.cache.find(r => r.name.toLowerCase().includes('hệ thống bá khí') || r.name.toLowerCase().includes('khôi lỗi ly'));
    if (!botRole) {
      botRole = await guild.roles.create({
        name: '⚙️ Hệ Thống Bá Khí',
        color: 0xFFD700,
        hoist: true,
        permissions: [PermissionFlagsBits.Administrator]
      }).catch(() => null);
    } else {
      await botRole.edit({ name: '⚙️ Hệ Thống Bá Khí', color: 0xFFD700, hoist: true }).catch(() => {});
      await botRole.setPermissions([PermissionFlagsBits.Administrator]).catch(() => {});
    }
    if (botRole) {
      const me = guild.members.me;
      if (me) await me.roles.add(botRole).catch(() => {});
    }

    // Quyền nền cho member thường
    const basePerms = [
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

    // 2. Trưởng Lão: Không Admin, Không Kick/Ban/Clear
    const truongLaoRole = await ensureRole(guild, {
      keyword: 'trưởng lão',
      name: '📜 Trưởng Lão',
      color: 0x9B59B6,
      hoist: true,
      permissions: basePerms
    });

    // 3. Hộ Pháp / Chấp Pháp: Có Kick/Ban nhưng sẽ qua duyệt của Tông Chủ
    const hoPhapPerms = [
      ...basePerms,
      PermissionFlagsBits.KickMembers,
      PermissionFlagsBits.BanMembers,
      PermissionFlagsBits.ModerateMembers
    ];
    const hoPhapRole = await ensureRole(guild, {
      keyword: 'hộ pháp',
      name: '🛡️ Hộ Pháp',
      color: 0x3498DB,
      hoist: true,
      permissions: hoPhapPerms
    });

    // 4. Sư thúc: Dân thường, ở lâu, màu riêng không trùng Tiểu bối
    const suThucRole = await ensureRole(guild, {
      keyword: 'sư thúc',
      name: '🧙 Sư thúc',
      color: 0x1ABC9C,
      hoist: true,
      permissions: basePerms
    });

    // 5. Tiểu bối: Tân thủ màu xám nhạt #95A5A6
    const tieuBoiRole = await ensureRole(guild, {
      keyword: 'tiểu bối',
      name: 'Tiểu bối',
      color: 0x95A5A6,
      hoist: true,
      permissions: basePerms
    });

    // ====== SẮP XẾP THỨ TỰ ROLE (trừ Tông Chủ) ======
    try {
      const anchor = guild.roles.cache.find(r => r.name.toLowerCase().includes(ANCHOR_ROLE_KEYWORD));
      const positions = [];

      if (botRole) positions.push({ role: botRole.id, position: Math.max(1, guild.roles.cache.size - 2) });
      if (truongLaoRole) positions.push({ role: truongLaoRole.id, position: Math.max(1, (botRole?.position || 10) - 1) });
      if (hoPhapRole) positions.push({ role: hoPhapRole.id, position: Math.max(1, (truongLaoRole?.position || 9) - 1) });
      if (suThucRole) positions.push({ role: suThucRole.id, position: Math.max(1, (hoPhapRole?.position || 8) - 1) });
      if (anchor) positions.push({ role: anchor.id, position: 2 });
      if (tieuBoiRole) positions.push({ role: tieuBoiRole.id, position: 1 });

      if (positions.length) {
        await guild.roles.setPositions(positions).catch(err => console.log('⚠️ Lỗi sắp xếp role:', err.message));
      }
    } catch (e) { console.log('⚠️ Lỗi setPositions:', e.message); }

    // ====== PHÂN QUYỀN KHU TRƯỞNG LÃO ĐƯỜNG ======
    const tlCategory = guild.channels.cache.find(c =>
      c.type === ChannelType.GuildCategory && c.name.toUpperCase().includes('TRƯỞNG LÃO')
    );

    if (tlCategory) {
      // Ẩn cả danh mục với @everyone và role thấp
      await tlCategory.permissionOverwrites.edit(everyone, { ViewChannel: false }).catch(() => {});
      if (tieuBoiRole) await tlCategory.permissionOverwrites.edit(tieuBoiRole, { ViewChannel: false }).catch(() => {});
      if (suThucRole) await tlCategory.permissionOverwrites.edit(suThucRole, { ViewChannel: false }).catch(() => {});

      // Trưởng Lão và Hộ Pháp: ẩn toàn bộ danh mục mặc định, chỉ mở từng kênh cụ thể
      for (const r of [truongLaoRole, hoPhapRole].filter(Boolean)) {
        await tlCategory.permissionOverwrites.edit(r, { ViewChannel: false }).catch(() => {});
      }

      // Đảm bảo có voice Mật-Thất trong Trưởng Lão Đường
      let matThatVoice = guild.channels.cache.find(c =>
        c.type === ChannelType.GuildVoice && c.parentId === tlCategory.id &&
        (c.name.toLowerCase().includes('mật-thất') || c.name.toLowerCase().includes('mat-that'))
      );
      if (!matThatVoice) {
        matThatVoice = await guild.channels.create({
          name: '🔊｜Mật-Thất-Voice',
          type: ChannelType.GuildVoice,
          parent: tlCategory.id
        }).catch(() => null);
      }

      for (const ch of tlCategory.children.cache.values()) {
        const lower = ch.name.toLowerCase();

        // Kênh nghị sự & voice mật thất: cho Trưởng Lão + Hộ Pháp thấy
        if (lower.includes('nghị-sự') || lower.includes('nghi-su') || ch.id === matThatVoice?.id) {
          for (const r of [truongLaoRole, hoPhapRole].filter(Boolean)) {
            if (ch.type === ChannelType.GuildText) {
              await ch.permissionOverwrites.edit(r, {
                ViewChannel: true,
                SendMessages: true,
                ReadMessageHistory: true,
                AttachFiles: true,
                EmbedLinks: true
              }).catch(() => {});
            } else if (ch.type === ChannelType.GuildVoice) {
              await ch.permissionOverwrites.edit(r, {
                ViewChannel: true,
                Connect: true,
                Speak: true
              }).catch(() => {});
            }
          }
        } else {
          // Các kênh khác (nhật ký, hồ sơ, thử nghiệm, bộ nhớ): ẩn với Trưởng Lão + Hộ Pháp
          for (const r of [truongLaoRole, hoPhapRole].filter(Boolean)) {
            await ch.permissionOverwrites.edit(r, { ViewChannel: false }).catch(() => {});
          }
        }
      }
    }

    console.log('✅ Đã hoàn tất thiết lập role và quyền Trưởng Lão Đường!');
    return true;
  } catch (e) {
    console.error('❌ Lỗi setupRolesAndPermissions:', e);
    return false;
  }
}

// ====== LẤY KÊNH NGHỊ SỰ ĐỂ GỬI DUYỆT ======
function getNghiSuChannel(guild) {
  return guild.channels.cache.find(c =>
    c.type === ChannelType.GuildText && (c.name.toLowerCase().includes('nghị-sự') || c.name.toLowerCase().includes('nghi-su'))
  );
}

// ====== GỬI YÊU CẦU DUYỆT KICK/BAN TỪ HỘ PHÁP ======
async function createModApprovalRequest(guild, { type, executor, targetUser, reason }) {
  const ch = getNghiSuChannel(guild) || getLogChannel(guild);
  if (!ch) return;

  const id = `${Date.now()}_${Math.floor(Math.random() * 9999)}`;
  pendingModActions.set(id, {
    type,
    executorId: executor.id,
    targetId: targetUser.id,
    reason: reason || 'Không có lý do'
  });

  const embed = new EmbedBuilder()
    .setTitle(`⚖️ Đề Xuất ${type === 'kick' ? 'KICK' : 'BAN'} — Chờ Tông Chủ Phê Duyệt`)
    .setColor(0xE67E22)
    .setDescription(`**Hộ Pháp** <@${executor.id}> đề xuất ${type === 'kick' ? 'trục xuất' : 'cấm'} <@${targetUser.id}>.`)
    .addFields(
      { name: 'Đối tượng', value: `${targetUser.tag} (${targetUser.id})`, inline: true },
      { name: 'Người đề xuất', value: `${executor.user.tag}`, inline: true },
      { name: 'Lý do', value: reason || 'Không có lý do' }
    )
    .setFooter({ text: `Mã yêu cầu: ${id} • ${vnTimeString()}` });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`modapprove_${id}`).setLabel('✅ Tông Chủ Duyệt').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`modreject_${id}`).setLabel('❌ Bác Bỏ').setStyle(ButtonStyle.Danger)
  );

  await ch.send({ content: `<@${guild.ownerId}> cần phê duyệt kỷ luật!`, embeds: [embed], components: [row] }).catch(() => {});
}

// ====== BỘ NHỚ ======
async function loadMemory(guild) {
  try {
    memoryChannel = MEMORY_CHANNEL_ID
      ? guild.channels.cache.get(MEMORY_CHANNEL_ID)
      : guild.channels.cache.find(c => c.type === ChannelType.GuildText && (c.name.includes('bộ-nhớ') || c.name.includes('bo-nho') || c.name.includes('memory')));

    if (!memoryChannel) {
      memoryChannel = await guild.channels.create({
        name: '🧠｜bộ-nhớ-bá-khí',
        type: ChannelType.GuildText,
        permissionOverwrites: [
          { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
          { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.ManageMessages] },
          { id: guild.ownerId, allow: [PermissionFlagsBits.ViewChannel] }
        ]
      });
    }

    const msgs = await memoryChannel.messages.fetch({ limit: 15 });
    const withFile = msgs.find(m => m.attachments.some(a => a.name === 'memory.json'));
    if (withFile) {
      memoryMessage = withFile;
      const att = withFile.attachments.find(a => a.name === 'memory.json');
      const res = await fetch(att.url);
      const data = await res.json();
      if (data && data.users) {
        memoryStore = { users: data.users, globalRules: data.globalRules || [] };
        console.log(`✅ Đã tải bộ nhớ ${Object.keys(memoryStore.users).length} người + ${memoryStore.globalRules.length} luật chung.`);
      }
    } else {
      await syncMemory(true);
    }
  } catch (e) { console.error('Lỗi loadMemory:', e.message); }
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => syncMemory(), 4000);
}

async function syncMemory(forceNew = false) {
  if (!memoryChannel) return;
  try {
    const buf = Buffer.from(JSON.stringify(memoryStore, null, 2), 'utf-8');
    const attachment = new AttachmentBuilder(buf, { name: 'memory.json' });
    if (memoryMessage && !forceNew) {
      try {
        await memoryMessage.edit({ content: '🧠 Bộ nhớ Hệ Thống Bá Khí (tự động lưu)', files: [attachment] });
        return;
      } catch (e) {}
    }
    memoryMessage = await memoryChannel.send({ content: '🧠 Bộ nhớ Hệ Thống Bá Khí (tự động lưu)', files: [attachment] });
    await memoryMessage.pin().catch(() => {});
  } catch (e) { console.error('Lỗi syncMemory:', e.message); }
}

// ====== READY ======
client.once('ready', async () => {
  console.log(`🐉 Hệ Thống Bá Khí online: ${client.user.tag}`);
  client.user.setActivity('Hệ Thống Bá Khí', { type: ActivityType.Watching });

  try {
    if (GUILD_ID) {
      const guild = await client.guilds.fetch(GUILD_ID);
      await guild.commands.set(commands);
      console.log('✅ Đã đăng ký lệnh tại server!');
      await setupRolesAndPermissions(guild);
      await loadMemory(guild);
    } else {
      await client.application.commands.set(commands);
      console.log('⚠️ Chưa có GUILD_ID.');
    }
  } catch (e) { console.error('Lỗi ready:', e); }

  setInterval(updateStats, 10 * 60 * 1000);
  updateStats();
});

// ====== ROLE AN TOÀN ======
function canAssignRole(guild, role) {
  if (!role || role.managed) return { ok: false, reason: 'Role không hợp lệ hoặc là role tích hợp.' };
  const botMember = guild.members.me;
  if (!botMember) return { ok: false, reason: 'Không tìm thấy bot trong guild.' };
  if (role.position >= botMember.roles.highest.position) {
    return { ok: false, reason: `Role ${role.name} nằm cao hơn hoặc ngang role cao nhất của bot.` };
  }
  const anchor = guild.roles.cache.find(r => r.name.toLowerCase().includes(ANCHOR_ROLE_KEYWORD));
  if (anchor && role.position >= anchor.position) {
    return { ok: false, reason: `Cấm set role ${role.name} vì nằm ngang hoặc trên role mốc "${anchor.name}".` };
  }
  return { ok: true };
}

function getUserTier(member) {
  if (!member) return { level: 0, title: 'Khách' };
  if (member.id === member.guild.ownerId) return { level: 4, title: 'Chủ server / Tông Chủ tối cao' };
  const roleNames = member.roles.cache.map(r => r.name.toLowerCase());
  let best = { level: 0, title: 'Tiểu bối / đệ tử thường' };
  for (const tier of ROLE_TIERS) {
    if (tier.keywords.some(k => roleNames.some(rn => rn.includes(k))) && tier.level > best.level) best = tier;
  }
  return best;
}

// ====== THỐNG KÊ ======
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
      category = await guild.channels.create({ name: NEW_CAT_NAME, type: ChannelType.GuildCategory });
    } else if (category.name !== NEW_CAT_NAME) {
      await category.setName(NEW_CAT_NAME).catch(() => {});
    }

    const total = guild.memberCount;
    const online = guild.members.cache.filter(m => m.presence?.status === 'online').size;
    const offline = guild.members.cache.filter(m => !m.presence || m.presence.status === 'offline').size;
    const idle = guild.members.cache.filter(m => m.presence?.status === 'idle').size;

    const now = new Date(Date.now() + 7 * 3600 * 1000);
    const dd = String(now.getUTCDate()).padStart(2, '0');
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const yyyy = now.getUTCFullYear();

    const stats = [
      { key: 'date', name: `📅｜${dd}/${mm}/${yyyy}｜Khí Trời Hôm Nay` },
      { key: 'total', name: `👥｜Tổng Đệ Tử: ${total}` },
      { key: 'status', name: `🟢｜Online: ${online}  ⚫｜Offline: ${offline}  🌙｜Treo: ${idle}` }
    ];

    for (const s of stats) {
      let ch = guild.channels.cache.find(c => c.type === ChannelType.GuildVoice && c.name.startsWith(getPrefix(s.key)));
      if (!ch) {
        await guild.channels.create({
          name: s.name,
          type: ChannelType.GuildVoice,
          parent: category.id,
          permissionOverwrites: [{ id: guild.roles.everyone.id, deny: [PermissionFlagsBits.Connect] }]
        });
      } else {
        if (ch.name !== s.name) await ch.setName(s.name).catch(() => {});
        if (ch.parentId !== category.id) await ch.setParent(category.id, { lockPermissions: false }).catch(() => {});
      }
    }
  } catch (e) { console.log('Lỗi updateStats:', e.message); }
}
function getPrefix(key) { return key === 'date' ? '📅' : key === 'total' ? '👥' : '🟢'; }

// ====== CHÀO MỪNG + AUTO ROLE TIỂU BỐI ======
client.on('guildMemberAdd', async (member) => {
  try {
    const guild = member.guild;
    const role = guild.roles.cache.find(r => r.name.toLowerCase().includes(WELCOME_ROLE_KEYWORD));
    let assigned = false;
    if (role) {
      const check = canAssignRole(guild, role);
      if (check.ok) {
        await member.roles.add(role).catch(() => {});
        assigned = true;
      } else {
        console.log(`⚠️ Không cấp được role "${role.name}" cho ${member.user.tag}: ${check.reason}`);
      }
    }

    const introCh = guild.channels.cache.find(c => c.type === ChannelType.GuildText && (c.name.includes('bàn-trà') || c.name.includes('ban-tra')));
    const welcomeCh = guild.channels.cache.find(c => c.type === ChannelType.GuildText && (c.name.includes('bái-sư') || c.name.includes('chào-mừng') || c.name.includes('welcome'))) || introCh;

    if (welcomeCh) {
      const roleText = assigned && role ? `**${role.name}**` : 'chưa được cấp role';
      const introText = introCh ? `<#${introCh.id}>` : 'kênh **💬 | bàn-trà**';
      const embed = new EmbedBuilder()
        .setTitle('🐉 Bá Khí Tông Nghênh Đón Tân Đệ Tử')
        .setColor(0xE74C3C)
        .setDescription(`Lại thêm một tiểu bối bước chân vào **Bá Khí Tông**: ${member}!\n\nNgươi đã được ban role ${roleText}. Hãy vào ${introText} giới thiệu bản thân để chứng minh khí phách, đừng để bản hệ thống khinh thường!`)
        .setThumbnail(member.user.displayAvatarURL())
        .setFooter({ text: 'Không tu đạo, tu khí phách — Bá Khí Tông' });
      welcomeCh.send({ embeds: [embed] }).catch(() => {});
    }

    await sendAuditLog(guild, {
      title: '🪷 Tân Đệ Tử Nhập Tông',
      description: `${member} vừa gia nhập **Bá Khí Tông**.`,
      fields: [
        { name: 'Tài khoản', value: `${member.user.tag} (${member.id})`, inline: true },
        { name: 'Role tự động', value: assigned && role ? role.name : 'Không cấp được', inline: true }
      ],
      color: 0x2ECC71
    });
  } catch (e) { console.error('Lỗi guildMemberAdd:', e); }
});

// ====== TẠM BIỆT + BẮT KICK NATIVE CỦA HỘ PHÁP ======
client.on('guildMemberRemove', async (member) => {
  try {
    // Kiểm tra xem có phải bị kick bởi Hộ Pháp không
    const kickRes = await findAuditExecutor(member.guild, AuditLogEvent.MemberKick, member.id);
    if (kickRes) {
      const exec = kickRes.executor;
      const execRoles = exec.roles.cache.map(r => r.name.toLowerCase());
      const isHoPhap = execRoles.some(n => n.includes('hộ pháp') || n.includes('chấp pháp'));
      if (isHoPhap && !isTongChuMember(exec)) {
        const ch = getNghiSuChannel(member.guild) || getLogChannel(member.guild);
        if (ch) {
          const embed = new EmbedBuilder()
            .setTitle('⚖️ Hộ Pháp Vừa Kick Thành Viên — Tông Chủ Xem Xét')
            .setColor(0xE67E22)
            .setDescription(`**${exec}** đã kick **${member.user.tag}** (${member.id}).`)
            .addFields(
              { name: 'Lý do Audit Log', value: kickRes.entry.reason || 'Không có lý do' },
              { name: 'Hành động', value: 'Nếu hợp lệ thì bỏ qua. Nếu lạm quyền, Tông Chủ có thể xử lý Hộ Pháp.' }
            )
            .setFooter({ text: vnTimeString() });
          await ch.send({ content: `<@${member.guild.ownerId}> ⚠️ Hộ Pháp vừa tự kick người!`, embeds: [embed] }).catch(() => {});
        }
      }
    }

    const ch = member.guild.channels.cache.find(c =>
      c.type === ChannelType.GuildText && (c.name.includes('phi-thăng') || c.name.includes('tiễn-đạo-hữu') || c.name.includes('tạm-biệt') || c.name.includes('goodbye') || c.name.includes('bye'))
    );
    if (ch && !kickRes) {
      const embed = new EmbedBuilder()
        .setTitle('🍂 Một Đạo Hữu Rời Tông Môn')
        .setColor(0x7F8C8D)
        .setDescription(`**${member.user.tag}** đã rời khỏi Bá Khí Tông.\n\nKẻ không đủ khí phách thì không trụ nổi nơi này. Đi đi, đừng ngoảnh lại!`)
        .setThumbnail(member.user.displayAvatarURL())
        .setFooter({ text: 'Bá Khí Tông — Chỉ giữ người có khí phách' });
      ch.send({ embeds: [embed] }).catch(() => {});
    }

    await sendAuditLog(member.guild, {
      title: '🍂 Đạo Hữu Rời Tông',
      description: `${member.user.tag} (${member.id}) đã rời server.`,
      color: 0x95A5A6
    });
  } catch (e) {}
});

// ====== BẮT BAN NATIVE CỦA HỘ PHÁP ======
client.on('guildBanAdd', async (ban) => {
  try {
    const guild = ban.guild;
    const res = await findAuditExecutor(guild, AuditLogEvent.MemberBanAdd, ban.user.id);
    if (!res) return;
    const exec = res.executor;
    const execRoles = exec.roles.cache.map(r => r.name.toLowerCase());
    const isHoPhap = execRoles.some(n => n.includes('hộ pháp') || n.includes('chấp pháp'));
    if (!isHoPhap || isTongChuMember(exec)) return;

    const ch = getNghiSuChannel(guild) || getLogChannel(guild);
    if (!ch) return;

    const embed = new EmbedBuilder()
      .setTitle('⚖️ Hộ Pháp Vừa Ban Thành Viên — Tông Chủ Quyết Định')
      .setColor(0xE74C3C)
      .setDescription(`**${exec}** đã ban **${ban.user.tag}** (${ban.user.id}).`)
      .addFields(
        { name: 'Lý do Audit Log', value: res.entry.reason || 'Không có lý do' }
      )
      .setFooter({ text: vnTimeString() });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`keepban_${ban.user.id}`).setLabel('✅ Đồng Ý (Giữ Ban)').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`undoBan_${ban.user.id}`).setLabel('↩️ Hoàn Tác (Unban)').setStyle(ButtonStyle.Danger)
    );

    await ch.send({ content: `<@${guild.ownerId}> 🚨 Hộ Pháp vừa ban người, cần Tông Chủ xác nhận!`, embeds: [embed], components: [row] }).catch(() => {});
  } catch (e) {}
});

// ====== TEMP VOICE ======
client.on('voiceStateUpdate', async (oldState, newState) => {
  try {
    const guild = newState.guild || oldState.guild;
    const member = newState.member || oldState.member;
    if (newState.channel) {
      const chName = newState.channel.name || '';
      if (member && !member.user.bot && (chName.includes('Tạo-Động-Phù') || chName.includes('Tạo-Phòng') || chName.includes('Tạo-Động'))) {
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
        });
        tempVoices.set(room.id, member.id);
        await member.voice.setChannel(room).catch(() => {});
      }
    }
    if (oldState.channel && tempVoices.has(oldState.channel.id)) {
      const ch = oldState.channel;
      if (ch.members.size === 0) {
        tempVoices.delete(ch.id);
        await ch.delete().catch(() => {});
      }
    }
  } catch (err) { console.error('❌ LỖI TEMP VOICE:', err); }
});

// ====== AUDIT LOG: KÊNH & ROLE ======
client.on('channelCreate', async (channel) => {
  if (!channel.guild) return;
  const res = await findAuditExecutor(channel.guild, AuditLogEvent.ChannelCreate, channel.id);
  if (!res || !isHighAuthority(res.executor)) return;
  await sendAuditLog(channel.guild, {
    title: '🛠️ Tạo Kênh Mới',
    description: `<@${res.executor.id}> đã tạo kênh ${channel}.`,
    fields: [
      { name: 'Người thực hiện', value: `${res.executor.user.tag} (${getUserTier(res.executor).title})`, inline: true },
      { name: 'Danh mục', value: channel.parent ? channel.parent.name : 'Không có', inline: true }
    ],
    color: 0x3498DB, critical: true, executorId: res.executor.id
  });
});

client.on('channelDelete', async (channel) => {
  if (!channel.guild) return;
  const res = await findAuditExecutor(channel.guild, AuditLogEvent.ChannelDelete, channel.id);
  if (!res || !isHighAuthority(res.executor)) return;
  await sendAuditLog(channel.guild, {
    title: '🗑️ Xóa Kênh',
    description: `<@${res.executor.id}> đã xóa kênh **${channel.name}**.`,
    fields: [{ name: 'Người thực hiện', value: `${res.executor.user.tag} (${getUserTier(res.executor).title})`, inline: true }],
    color: 0xE74C3C, critical: true, executorId: res.executor.id
  });
});

client.on('channelUpdate', async (oldChannel, newChannel) => {
  if (!newChannel.guild) return;
  const changes = [];
  if (oldChannel.name !== newChannel.name) changes.push(`Đổi tên: **${oldChannel.name}** → **${newChannel.name}**`);
  if (oldChannel.parentId !== newChannel.parentId) changes.push(`Chuyển danh mục`);
  const oldPerm = JSON.stringify(oldChannel.permissionOverwrites?.cache?.map(o => o.allow.bitfield + '_' + o.deny.bitfield) || []);
  const newPerm = JSON.stringify(newChannel.permissionOverwrites?.cache?.map(o => o.allow.bitfield + '_' + o.deny.bitfield) || []);
  const permChanged = oldPerm !== newPerm;
  if (permChanged) changes.push('🔐 **Có thay đổi quyền hạn kênh/danh mục**');
  if (!changes.length) return;

  const res = await findAuditExecutor(newChannel.guild, AuditLogEvent.ChannelUpdate, newChannel.id);
  if (!res || !isHighAuthority(res.executor)) return;

  await sendAuditLog(newChannel.guild, {
    title: '📝 Cập Nhật Kênh',
    description: `<@${res.executor.id}> đã chỉnh sửa kênh ${newChannel}.`,
    fields: [
      { name: 'Người thực hiện', value: `${res.executor.user.tag} (${getUserTier(res.executor).title})`, inline: true },
      { name: 'Thay đổi', value: changes.join('\n').slice(0, 1024) }
    ],
    color: permChanged ? 0xE74C3C : 0xF39C12, critical: permChanged, executorId: res.executor.id
  });
});

client.on('roleCreate', async (role) => {
  const res = await findAuditExecutor(role.guild, AuditLogEvent.RoleCreate, role.id);
  if (!res || !isHighAuthority(res.executor)) return;
  await sendAuditLog(role.guild, {
    title: '🎭 Tạo Vai Trò Mới',
    description: `<@${res.executor.id}> đã tạo role **${role.name}**.`,
    fields: [{ name: 'Người thực hiện', value: `${res.executor.user.tag}`, inline: true }],
    color: 0x3498DB, critical: true, executorId: res.executor.id
  });
});

client.on('roleDelete', async (role) => {
  const res = await findAuditExecutor(role.guild, AuditLogEvent.RoleDelete, role.id);
  if (!res || !isHighAuthority(res.executor)) return;
  await sendAuditLog(role.guild, {
    title: '🗑️ Xóa Vai Trò',
    description: `<@${res.executor.id}> đã xóa role **${role.name}**.`,
    fields: [{ name: 'Người thực hiện', value: `${res.executor.user.tag}`, inline: true }],
    color: 0xE74C3C, critical: true, executorId: res.executor.id
  });
});

client.on('roleUpdate', async (oldRole, newRole) => {
  const changes = [];
  if (oldRole.name !== newRole.name) changes.push(`Đổi tên: **${oldRole.name}** → **${newRole.name}**`);
  if (oldRole.hexColor !== newRole.hexColor) changes.push(`Đổi màu: **${oldRole.hexColor}** → **${newRole.hexColor}**`);
  const permChanged = oldRole.permissions.bitfield !== newRole.permissions.bitfield;
  if (permChanged) changes.push(`🔐 **Thay đổi quyền hạn role!**\nCũ: ${summarizePermissions(oldRole.permissions)}\nMới: ${summarizePermissions(newRole.permissions)}`);
  if (!changes.length) return;

  const res = await findAuditExecutor(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id);
  if (!res || !isHighAuthority(res.executor)) return;

  await sendAuditLog(newRole.guild, {
    title: '📝 Cập Nhật Vai Trò',
    description: `<@${res.executor.id}> đã chỉnh sửa role **${newRole.name}**.`,
    fields: [
      { name: 'Người thực hiện', value: `${res.executor.user.tag}`, inline: true },
      { name: 'Thay đổi', value: changes.join('\n').slice(0, 1024) }
    ],
    color: permChanged ? 0xE74C3C : 0xF39C12, critical: permChanged, executorId: res.executor.id
  });
});

client.on('guildMemberUpdate', async (oldMember, newMember) => {
  try {
    const added = newMember.roles.cache.filter(r => !oldMember.roles.cache.has(r.id));
    const removed = oldMember.roles.cache.filter(r => !newMember.roles.cache.has(r.id));
    if (!added.size && !removed.size) return;

    const res = await findAuditExecutor(newMember.guild, AuditLogEvent.MemberRoleUpdate, newMember.id);
    if (!res || !isHighAuthority(res.executor)) return;

    const lines = [];
    if (added.size) lines.push(`➕ Cấp: ${added.map(r => `**${r.name}**`).join(', ')}`);
    if (removed.size) lines.push(`➖ Gỡ: ${removed.map(r => `**${r.name}**`).join(', ')}`);

    await sendAuditLog(newMember.guild, {
      title: '👤 Thay Đổi Vai Trò Thành Viên',
      description: `<@${res.executor.id}> đã thay đổi role của ${newMember}.`,
      fields: [
        { name: 'Người thực hiện', value: `${res.executor.user.tag}`, inline: true },
        { name: 'Chi tiết', value: lines.join('\n').slice(0, 1024) }
      ],
      color: 0x9B59B6, executorId: res.executor.id
    });
  } catch (e) {}
});

// ====== HỌC TRÍ NHỚ ======
async function learnAboutUser(member, userText, botText, userRec) {
  if (!genAI) return;
  try {
    const oldFacts = userRec.facts || [];
    const prompt = `Thông tin cũ về "${member.displayName}":\n${oldFacts.length ? oldFacts.map(f => '- ' + f).join('\n') : '(chưa có)'}\n\nHội thoại mới:\nNgười dùng: ${userText}\nHệ thống: ${botText}\n\nCập nhật tối đa 12 ý ghi nhớ ngắn. Trả về DUY NHẤT mảng JSON dạng ["ý 1"].`;
    const model = genAI.getGenerativeModel({ model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite' });
    const result = await model.generateContent(prompt);
    let raw = result.response.text().trim();
    const start = raw.indexOf('['), end = raw.lastIndexOf(']');
    if (start !== -1 && end !== -1) raw = raw.slice(start, end + 1);
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) { userRec.facts = arr.map(x => String(x).slice(0, 100)).slice(0, 12); scheduleSave(); }
  } catch (e) { console.log('⚠️ Lỗi học user:', e.message); }
}

async function learnGlobalRule(member, rawText, botReply) {
  if (!genAI) return;
  try {
    const existing = memoryStore.globalRules || [];
    const prompt = `Trích xuất "chỉ thị / luật ứng xử" từ lời của cấp cao (${member.displayName}).\n\nLuật đã có:\n${existing.length ? existing.map(r => '- ' + r).join('\n') : '(chưa có)'}\n\nCấp cao vừa nói: "${rawText}"\nHệ thống đáp: "${botReply}"\n\nCập nhật tối đa 10 luật ngắn. Trả về DUY NHẤT mảng JSON dạng ["luật 1"].`;
    const model = genAI.getGenerativeModel({ model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite' });
    const result = await model.generateContent(prompt);
    let raw = result.response.text().trim();
    const start = raw.indexOf('['), end = raw.lastIndexOf(']');
    if (start !== -1 && end !== -1) raw = raw.slice(start, end + 1);
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) { memoryStore.globalRules = arr.map(x => String(x).slice(0, 140)).slice(0, 10); scheduleSave(); }
  } catch (e) { console.log('⚠️ Lỗi học luật:', e.message); }
}

// ====== CHỐNG SPAM + CHAT AI ======
client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild) return;
  const content = (message.content || '').trim();
  if (!content) return;

  const now = Date.now();
  const arr = (spamMap.get(message.author.id) || []).filter(t => now - t < 5000);
  arr.push(now);
  spamMap.set(message.author.id, arr);
  if (arr.length >= 5) {
    await message.delete().catch(() => {});
    message.channel.send(`${message.author}, đừng spam kẻo bị Chấp Pháp để ý!`).then(m => setTimeout(() => m.delete().catch(() => {}), 4000));
    return;
  }

  if (/(https?:\/\/|discord\.gg)/i.test(content) && !message.member.permissions.has(PermissionFlagsBits.ManageMessages)) {
    await message.delete().catch(() => {});
    message.channel.send(`${message.author}, không được gửi link khi chưa được phép!`).then(m => setTimeout(() => m.delete().catch(() => {}), 4000));
    return;
  }

  const isMention = message.mentions.has(client.user);
  const inAIChannel = AI_CHANNEL_ID ? message.channelId === AI_CHANNEL_ID : /(bá-khí-các|hỏi-đáp|đàm-đạo|ai-chat|thử-nghiệm)/i.test(message.channel.name || '');

  if (isMention && !inAIChannel) {
    const target = AI_CHANNEL_ID ? `<#${AI_CHANNEL_ID}>` : '`#🤖｜bá-khí-các`';
    message.reply(`🐉 Sang kênh ${target} mà nói, đừng làm loạn đây!`).then(m => setTimeout(() => m.delete().catch(() => {}), 4000)).catch(() => {});
    return;
  }
  if (!inAIChannel) return;

  let isReplyToBot = false;
  if (message.reference && message.reference.messageId) {
    try {
      const refMsg = await message.channel.messages.fetch(message.reference.messageId);
      if (refMsg.author.id === client.user.id) isReplyToBot = true;
    } catch {}
  }

  const sessionUntil = activeSessions.get(message.author.id) || 0;
  const isFollowUp = sessionUntil > now && !message.mentions.users.some(u => u.id !== client.user.id);
  if (!isMention && !isReplyToBot && !isFollowUp) return;

  const mappedCurrent = formatMentionsForAI(content, message);
  const prompt = mappedCurrent.replace(new RegExp(`@${client.user.username}`, 'gi'), '').trim();
  if (!prompt) return message.reply('🐉 Gọi ta mà không nói gì à?').catch(() => {});
  if (!genAI) return message.reply('🐉 Hệ thống chưa mở trí tuệ (thiếu API Key).').catch(() => {});

  let channelContext = '(không có)';
  try {
    const fetched = await message.channel.messages.fetch({ limit: 20, before: message.id });
    const sorted = [...fetched.values()].reverse();
    const lines = [];
    for (const m of sorted) {
      if (!m.content || !m.content.trim()) continue;
      const speaker = m.author.id === client.user.id ? 'Hệ Thống Bá Khí' : (m.member?.displayName || m.author.username);
      lines.push(`${speaker}: ${formatMentionsForAI(m.content, m).slice(0, 160)}`);
    }
    if (lines.length) channelContext = lines.join('\n');
  } catch {}

  const uid = message.author.id;
  if (!memoryStore.users[uid]) memoryStore.users[uid] = { name: message.author.username, facts: [], history: [], interactions: 0 };
  const userRec = memoryStore.users[uid];
  userRec.name = message.member.displayName || message.author.username;
  userRec.interactions = (userRec.interactions || 0) + 1;
  userRec.lastSeen = now;

  const tier = getUserTier(message.member);
  const baseSys = `Bạn là Hệ Thống Bá Khí của tông môn Bá Khí Tông trong Discord. Trả lời CỰC KỲ NGẮN GỌN (1-2 câu), bình dân, cộc lốc. ĐỌC KỸ BỐI CẢNH KÊNH và LUẬT CHUNG. Nếu cấp trên vừa ra lệnh đổi thái độ với ai thì TUÂN THỦ NGAY.`;

  let persona = '';
  if (tier.level >= 3) persona = `NGƯỜI HỎI: ${tier.title}. Cực kỳ hèn hạ, nịnh nọt, sợ sệt, tự xưng "kẻ hèn".`;
  else if (tier.level === 2) persona = `NGƯỜI HỎI: ${tier.title}. Kính cẩn, sợ sệt, gọi "Trưởng Lão đại nhân".`;
  else if (tier.level === 1) persona = `NGƯỜI HỎI: ${tier.title}. Bớt láo, nể mặt.`;
  else persona = `NGƯỜI HỎI: ${tier.title}. Ngông ngông, láo láo, gọi "tiểu bối". Hỏi đàng hoàng đáp đàng hoàng, láo thì chửi thẳng, TRỪ KHI có luật cấp trên bảo phải ngoan với người này.`;

  const factsText = (userRec.facts && userRec.facts.length) ? userRec.facts.map(f => '- ' + f).join('\n') : '(chưa có)';
  const rulesText = (memoryStore.globalRules && memoryStore.globalRules.length) ? memoryStore.globalRules.map(r => '- ' + r).join('\n') : '(chưa có)';
  const historyLines = (userRec.history || []).slice(-8).map(h => `${h.role === 'user' ? 'Người dùng' : 'Hệ thống'}: ${h.text}`).join('\n');

  const fullPrompt = `[LUẬT CHUNG]:\n${rulesText}\n\n[BỐI CẢNH KÊNH]:\n${channelContext}\n\n[TRÍ NHỚ VỀ ${userRec.name}]:\n${factsText}\n\n[LỊCH SỬ RIÊNG]:\n${historyLines || '(mới)'}\n\n[Người dùng vừa nói]: ${mappedCurrent}`;

  try {
    await message.channel.sendTyping();
    const model = genAI.getGenerativeModel({ model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite', systemInstruction: `${baseSys}\n${persona}` });
    const result = await model.generateContent(fullPrompt);
    const text = result.response.text().slice(0, 2000);
    await message.reply(text).catch(() => {});

    userRec.history = userRec.history || [];
    userRec.history.push({ role: 'user', text: mappedCurrent });
    userRec.history.push({ role: 'model', text });
    if (userRec.history.length > 12) userRec.history = userRec.history.slice(-12);
    activeSessions.set(uid, Date.now() + 2 * 60 * 1000);
    scheduleSave();

    if (userRec.interactions % LEARN_EVERY === 0) setTimeout(() => learnAboutUser(message.member, mappedCurrent, text, userRec), 1200);
    if (tier.level >= 2) setTimeout(() => learnGlobalRule(message.member, mappedCurrent, text), 1200);
  } catch (err) {
    console.error('❌ Lỗi AI:', err.message);
    if (tier.level >= 2) message.reply('Kẻ hèn chết mất, mạng lag quá đại nhân tha lỗi!').catch(() => {});
    else message.reply('Bản hệ thống đang bận, tiểu bối cút qua một bên!').catch(() => {});
  }
});

// ====== XỬ LÝ LỆNH & NÚT DUYỆT ======
client.on('interactionCreate', async (interaction) => {
  // --- Nút bấm ---
  if (interaction.isButton()) {
    const id = interaction.customId;

    // Duyệt Kick/Ban từ bot
    if (id.startsWith('modapprove_') || id.startsWith('modreject_')) {
      if (!isTongChuMember(interaction.member)) {
        return interaction.reply({ content: '🩸 Chỉ **Tông Chủ** mới được phê duyệt!', ephemeral: true });
      }
      const reqId = id.split('_')[1];
      const req = pendingModActions.get(reqId);
      if (!req) return interaction.reply({ content: 'Yêu cầu đã hết hạn hoặc đã xử lý.', ephemeral: true });

      if (id.startsWith('modapprove_')) {
        const targetMember = await interaction.guild.members.fetch(req.targetId).catch(() => null);
        if (targetMember) {
          if (req.type === 'kick') await targetMember.kick(req.reason).catch(() => {});
          else await interaction.guild.members.ban(req.targetId, { reason: req.reason }).catch(() => {});
        }
        pendingModActions.delete(reqId);
        await interaction.update({ content: `✅ Tông Chủ đã duyệt ${req.type === 'kick' ? 'KICK' : 'BAN'} <@${req.targetId}>.`, components: [] });
        await sendAuditLog(interaction.guild, {
          title: `⚔️ Tông Chủ Duyệt ${req.type.toUpperCase()}`,
          description: `<@${interaction.user.id}> đã duyệt ${req.type} <@${req.targetId}> (đề xuất bởi <@${req.executorId}>).`,
          color: 0xE74C3C, executorId: interaction.user.id
        });
      } else {
        pendingModActions.delete(reqId);
        await interaction.update({ content: `❌ Tông Chủ đã bác bỏ đề xuất của <@${req.executorId}>.`, components: [] });
      }
      return;
    }

    // Giữ / Hoàn tác Ban native
    if (id.startsWith('keepban_') || id.startsWith('undoBan_')) {
      if (!isTongChuMember(interaction.member)) {
        return interaction.reply({ content: '🩸 Chỉ **Tông Chủ** mới được quyết định!', ephemeral: true });
      }
      const targetId = id.split('_')[1];
      if (id.startsWith('undoBan_')) {
        await interaction.guild.members.unban(targetId, 'Tông Chủ hoàn tác lệnh ban của Hộ Pháp').catch(() => {});
        await interaction.update({ content: `↩️ Tông Chủ đã hoàn tác ban và tha <@${targetId}> trở lại!`, components: [] });
      } else {
        await interaction.update({ content: `✅ Tông Chủ đã xác nhận giữ lệnh ban <@${targetId}>.`, components: [] });
      }
      return;
    }

    // Nút nhận role
    if (id.startsWith('role_')) {
      const roleId = id.replace('role_', '');
      const role = interaction.guild.roles.cache.get(roleId);
      if (!role) return interaction.reply({ content: 'Role không tồn tại.', ephemeral: true });
      const check = canAssignRole(interaction.guild, role);
      if (!check.ok) return interaction.reply({ content: `🛡️ Không thể set role này: ${check.reason}`, ephemeral: true });

      const member = interaction.member;
      if (member.roles.cache.has(roleId)) {
        await member.roles.remove(role);
        return interaction.reply({ content: `Đã thu hồi role **${role.name}**.`, ephemeral: true });
      } else {
        await member.roles.add(role);
        return interaction.reply({ content: `Đã nhận role **${role.name}**.`, ephemeral: true });
      }
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;
  const cmd = interaction.commandName;
  const tier = getUserTier(interaction.member);
  const isTongChu = isTongChuMember(interaction.member);

  const logCmd = async (title, detail, critical = false, color = 0xE67E22) => {
    if (isHighAuthority(interaction.member)) {
      await sendAuditLog(interaction.guild, {
        title: `⚡ Lệnh Quản Trị: ${title}`,
        description: detail,
        fields: [
          { name: 'Người thực hiện', value: `${interaction.user.tag} (${tier.title})`, inline: true },
          { name: 'Kênh', value: `${interaction.channel}`, inline: true }
        ],
        color, critical, executorId: interaction.user.id
      });
    }
  };

  if (cmd === 'help') {
    const embed = new EmbedBuilder()
      .setTitle('🐉 HỆ THỐNG BÁ KHÍ — HƯỚNG DẪN')
      .setColor(0xE74C3C)
      .setDescription('Hệ Thống Bá Khí — quản lý 24/7 của Bá Khí Tông.')
      .addFields(
        { name: 'Chat AI', value: 'Tag `@Hệ Thống Bá Khí` trong `#🤖｜bá-khí-các`.' },
        { name: 'Duyệt kỷ luật', value: 'Hộ Pháp `/kick` `/ban` sẽ gửi yêu cầu vào `#🧠｜nghị-sự` để Tông Chủ duyệt.' },
        { name: 'Lệnh chính', value: '`/help` `/ping` `/serverinfo` `/userinfo` `/homnay` `/poll` `/botmemory` `/caidat-vaitro` `/setuprole` `/setupstats` `/clear` (Tông Chủ) `/kick` `/ban` `/timeout` `/slowmode` `/say`' }
      );
    return interaction.reply({ embeds: [embed] });
  }

  if (cmd === 'ping') return interaction.reply(`🏓 Pong! Độ trễ: **${client.ws.ping}ms**`);

  if (cmd === 'caidat-vaitro') {
    await interaction.deferReply({ ephemeral: true });
    const ok = await setupRolesAndPermissions(interaction.guild);
    return interaction.editReply(ok ? '✅ Đã tạo/cập nhật toàn bộ role và phân quyền Trưởng Lão Đường!' : '❌ Có lỗi khi thiết lập role, xem Logs Render.');
  }

  if (cmd === 'botmemory') {
    const target = interaction.options.getUser('user');
    if (target) {
      const rec = memoryStore.users[target.id];
      const embed = new EmbedBuilder().setTitle(`🧠 Trí nhớ về ${target.username}`).setColor(0xE74C3C)
        .setDescription(rec ? `Tương tác: **${rec.interactions || 0}**\n\n**Ghi nhớ:**\n${(rec.facts && rec.facts.length) ? rec.facts.map(f => '• ' + f).join('\n') : '(chưa có)'}` : 'Chưa có dữ liệu.');
      return interaction.reply({ embeds: [embed], ephemeral: true });
    } else {
      const rules = memoryStore.globalRules || [];
      const embed = new EmbedBuilder().setTitle('📜 Luật chung & Trí nhớ tổng').setColor(0xE74C3C)
        .setDescription(`**Luật cấp trên:**\n${rules.length ? rules.map(r => '• ' + r).join('\n') : '(chưa có)'}\n\nSố người đã ghi nhớ: **${Object.keys(memoryStore.users).length}**`);
      return interaction.reply({ embeds: [embed], ephemeral: true });
    }
  }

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
    const member = await interaction.guild.members.fetch(target.id);
    const embed = new EmbedBuilder().setTitle(`📜 Hồ Sơ: ${target.username}`).setColor(0xE74C3C).setThumbnail(target.displayAvatarURL())
      .addFields(
        { name: 'Tên hiển thị', value: `${member.displayName}`, inline: true },
        { name: 'Tham gia', value: member.joinedAt.toLocaleDateString('vi-VN'), inline: true }
      );
    return interaction.reply({ embeds: [embed] });
  }

  if (cmd === 'homnay') {
    const now = new Date(Date.now() + 7 * 3600 * 1000);
    const days = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
    const embed = new EmbedBuilder().setTitle('📅 Khí Trời Hôm Nay').setColor(0xE74C3C)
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

  if (cmd === 'clear') {
    if (!isTongChu) {
      await logCmd('Cố dùng /clear trái phép', `${interaction.user} cố dùng \`/clear\` nhưng bị chặn.`, true, 0xE74C3C);
      return interaction.reply({ content: '🩸 Chỉ **Tông Chủ đại nhân** mới có quyền này!', ephemeral: true });
    }
    const n = interaction.options.getInteger('soluong');
    await interaction.channel.bulkDelete(n, true).catch(() => {});
    await logCmd('Xóa tin nhắn (/clear)', `<@${interaction.user.id}> đã xóa **${n}** tin nhắn.`, true, 0xE74C3C);
    return interaction.reply({ content: `🧹 Tông Chủ đại nhân đã dọn ${n} tin nhắn!`, ephemeral: true });
  }

  // ====== KICK (Hộ Pháp cần duyệt) ======
  if (cmd === 'kick') {
    const user = interaction.options.getUser('user');
    const lydo = interaction.options.getString('lydo') || 'Không có lý do';
    const hoPhapRole = interaction.guild.roles.cache.find(r => r.name.toLowerCase().includes('hộ pháp') || r.name.toLowerCase().includes('chấp pháp'));
    const callerHasHoPhap = interaction.member.roles.cache.has(hoPhapRole?.id);

    if (!isTongChu && callerHasHoPhap) {
      await interaction.deferReply({ ephemeral: true });
      await createModApprovalRequest(interaction.guild, { type: 'kick', executor: interaction.member, targetUser: user, reason: lydo });
      return interaction.editReply('⏳ Đã gửi đề xuất KICK đến `#🧠｜nghị-sự` chờ **Tông Chủ** phê duyệt.');
    }

    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (member) await member.kick(lydo).catch(() => {});
    await logCmd('Trục xuất (/kick)', `<@${interaction.user.id}> đã kick **${user.tag}**.\nLý do: ${lydo}`, true, 0xE74C3C);
    return interaction.reply(`⚔️ Đã kick **${user.tag}** | Lý do: ${lydo}`);
  }

  // ====== BAN (Hộ Pháp cần duyệt) ======
  if (cmd === 'ban') {
    const user = interaction.options.getUser('user');
    const lydo = interaction.options.getString('lydo') || 'Không có lý do';
    const hoPhapRole = interaction.guild.roles.cache.find(r => r.name.toLowerCase().includes('hộ pháp') || r.name.toLowerCase().includes('chấp pháp'));
    const callerHasHoPhap = interaction.member.roles.cache.has(hoPhapRole?.id);

    if (!isTongChu && callerHasHoPhap) {
      await interaction.deferReply({ ephemeral: true });
      await createModApprovalRequest(interaction.guild, { type: 'ban', executor: interaction.member, targetUser: user, reason: lydo });
      return interaction.editReply('⏳ Đã gửi đề xuất BAN đến `#🧠｜nghị-sự` chờ **Tông Chủ** phê duyệt.');
    }

    await interaction.guild.members.ban(user.id, { reason: lydo }).catch(() => {});
    await logCmd('Cấm thành viên (/ban)', `<@${interaction.user.id}> đã ban **${user.tag}**.\nLý do: ${lydo}`, true, 0xE74C3C);
    return interaction.reply(`🩸 Đã ban **${user.tag}** | Lý do: ${lydo}`);
  }

  if (cmd === 'timeout') {
    const user = interaction.options.getUser('user');
    const phut = interaction.options.getInteger('phut');
    const member = await interaction.guild.members.fetch(user.id);
    await member.timeout(phut * 60 * 1000).catch(() => {});
    await logCmd('Cấm chat tạm thời (/timeout)', `<@${interaction.user.id}> đã timeout **${user.tag}** trong **${phut} phút**.`, false, 0xE67E22);
    return interaction.reply(`🔇 Đã cấm chat **${user.tag}** trong ${phut} phút.`);
  }

  if (cmd === 'slowmode') {
    const giay = interaction.options.getInteger('giay');
    await interaction.channel.setRateLimitPerUser(giay);
    await logCmd('Đổi Slowmode', `<@${interaction.user.id}> đặt slowmode kênh ${interaction.channel} thành **${giay}s**.`, false, 0xF39C12);
    return interaction.reply(`🐢 Slowmode: **${giay}s**.`);
  }

  if (cmd === 'say') {
    const nd = interaction.options.getString('noidung');
    await interaction.channel.send(nd);
    await logCmd('Hệ thống nói thay (/say)', `<@${interaction.user.id}> đã gửi tin nhắn tại ${interaction.channel}:\n> ${nd.slice(0, 300)}`, false, 0xF39C12);
    return interaction.reply({ content: '✅ Đã gửi.', ephemeral: true });
  }

  if (cmd === 'setupstats') {
    await interaction.deferReply({ ephemeral: true });
    await updateStats();
    await logCmd('Cập nhật kênh thống kê (/setupstats)', `<@${interaction.user.id}> đã làm mới kênh thống kê.`, false, 0x3498DB);
    return interaction.editReply('✅ Đã cập nhật thống kê.');
  }

  if (cmd === 'setuprole') {
    const roleNamesList = ['Bá Khí Vệ', 'Đan Sư', 'Kiếm Tu', 'Phù Tu', 'Linh Sủng Sư'];
    let roles = roleNamesList.map(n => interaction.guild.roles.cache.find(r => r.name === n)).filter(Boolean);
    roles = roles.filter(r => canAssignRole(interaction.guild, r).ok);
    if (!roles.length) return interaction.reply({ content: '❌ Không có role hợp lệ.', ephemeral: true });

    const embed = new EmbedBuilder().setTitle('🎭 Chọn Con Đường Tu Hành').setColor(0xE74C3C).setDescription('Bấm nút bên dưới để nhận / thu hồi role.');
    const row = new ActionRowBuilder();
    for (const r of roles.slice(0, 5)) row.addComponents(new ButtonBuilder().setCustomId(`role_${r.id}`).setLabel(r.name).setStyle(ButtonStyle.Primary));
    await interaction.reply({ content: '✅ Đã gửi bảng chọn role.', ephemeral: true });
    await logCmd('Tạo bảng chọn role (/setuprole)', `<@${interaction.user.id}> đã tạo bảng nút chọn role tại ${interaction.channel}.`, false, 0x9B59B6);
    return interaction.channel.send({ embeds: [embed], components: [row] });
  }
});

client.login(process.env.TOKEN);
