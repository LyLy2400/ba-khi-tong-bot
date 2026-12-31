const {
  Client, GatewayIntentBits, EmbedBuilder,
  ChannelType, PermissionFlagsBits, AuditLogEvent
} = require('discord.js');
const express = require('express');

// ====== WEB KEEP-ALIVE 24/7 ======
const app = express();
app.get('/', (req, res) => res.send('🐉 Hệ Thống Bá Khí đang trấn giữ 24/7!'));
const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Web keep-alive cổng ${port}`));

// ====== CHỐNG CRASH ======
process.on('unhandledRejection', (err) => console.error('⚠️ UnhandledRejection:', err));
process.on('uncaughtException', (err) => console.error('⚠️ UncaughtException:', err));

// ====== CẤU HÌNH ======
const MAX_AUTO_PUNISH_PER_MIN = 3;
const AUTO_LOCK_MS = 10 * 60 * 1000;
const RAID_WINDOW_MS = 30 * 1000;
const RAID_MODE_MS = 10 * 60 * 1000;
const ANOMALY_WINDOW_MS = 10 * 1000;

// ====== BOT ======
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildModeration
  ]
});

// ====== TRẠNG THÁI ======
const pendingPunishCache = new Set();
const recentAuditCache = new Set();
const anomalyTracker = new Map();
const spamMap = new Map();
const warnMap = new Map();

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

function isHoPhap(member) {
  if (!member) return false;
  return member.roles.cache.some(r => /hộ pháp|ho phap|chấp pháp|chấp sự/i.test(r.name));
}

// Bảo vệ: Chủ server, bot, Tông Chủ, Phó Tông Chủ, Trưởng Lão (và role ngang/cao hơn Trưởng Lão)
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
  if (role.position >= me.roles.highest.position) {
    return { ok: false, reason: `Role ${role.name} nằm ngang hoặc trên role cao nhất của bot.` };
  }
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
  actorTag = 'Hệ Thống Bá Khí', protectedCase = false
}) {
  try {
    const ch = getExileChannel(guild) || getLogChannel(guild);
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
        `Bạn đã bị trời đất phế căn cơ, tước bỏ mọi tư cách đệ tử Bá Khí Tông và **CÚT ĐI**! Đừng bao giờ ngoảnh mặt lại nơi này!`
      );
    }

    embed.addFields(
      { name: 'Hình phạt', value: action, inline: true },
      { name: 'Người thực thi', value: actorTag, inline: true },
      { name: 'Thời gian', value: vnTime(), inline: true }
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
    await sendExileReport(guild, {
      target: executor.user, reason: description,
      action: 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)',
      actorTag: 'Hệ Thống Giám Sát', protectedCase: true
    });
    return;
  }
  await safePunishMember(guild, executor, severe ? 'ban' : 'timeout', description, 'Hệ Thống Giám Sát An Ninh');
}

// ====== READY ======
client.once('ready', () => {
  console.log(`🐉 Hệ Thống Bá Khí online: ${client.user.tag}`);
  client.user.setActivity('Trấn giữ Bá Khí Tông', { type: 3 });
});

// ====== CHÀO MỪNG + AUTO ROLE TIỂU BỐI + CHẶN BOT LẠ / RAID ======
client.on('guildMemberAdd', async (member) => {
  try {
    const guild = member.guild;
    const now = Date.now();

    // 1. Chặn bot lạ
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
          reason: 'Bot lạ vào server nhưng không xác định được người thêm. Chờ Tông Chủ kiểm tra!',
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

    // 2. Raid mode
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

    // 3. Tự cấp role Tiểu bối (nếu có role và bot đủ quyền cấp)
    const role = guild.roles.cache.find(r => /tiểu bối|tieu boi/i.test(r.name));
    let assigned = false;
    if (role) {
      const check = canAssignRole(guild, role);
      if (check.ok) {
        await member.roles.add(role).catch(() => {});
        assigned = true;
      } else {
        console.log(`⚠️ Không cấp được role "${role.name}": ${check.reason}`);
      }
    }

    // 4. Gửi tin chào mừng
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

// ====== TẠM BIỆT ======
client.on('guildMemberRemove', async (member) => {
  try {
    const guild = member.guild;
    if (member.user.bot) return;

    // Nếu bị kick bởi bot hoặc người khác thì không đăng tin "nhục chí phi thăng"
    const kickRes = await findAuditExecutor(guild, AuditLogEvent.MemberKick, member.id, 12000, true);
    if (kickRes) {
      const exec = kickRes.executor;
      if (exec.id !== client.user.id && !isTongChu(exec)) {
        await sendExileReport(guild, {
          target: member.user,
          reason: `Bị ${exec.user.tag} kick khỏi server (Lý do: ${kickRes.entry.reason || 'Không rõ'})`,
          action: 'CẢNH BÁO KICK KHÔNG QUA TÔNG CHỦ',
          actorTag: 'Hệ Thống Giám Sát',
          protectedCase: true
        });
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

// ====== TIN NHẮN: BẪY NGOẠI ĐẠO + CHỐNG LINK/TAG LOẠN ======
client.on('messageCreate', async (message) => {
  if (!message.guild || message.author.bot) return;
  const member = message.member;
  if (!member) return;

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
      return;
    }
    return; // Kênh ngoại đạo chỉ canh spawn
  }

  if (isProtectedMember(member)) return;

  // 2. Chặn link / invite lạ ở kênh thường
  if (/(https?:\/\/|discord\.gg|discord\.com\/invite)/i.test(content) &&
      !member.permissions.has(PermissionFlagsBits.ManageMessages) && !isHoPhap(member)) {
    await message.delete().catch(() => {});
    await warnUser(member, message.channel, 'Không được gửi link/invite khi chưa được phép!');
    return;
  }

  // 3. Chặn tag @everyone / @here trái phép
  if (message.mentions.everyone && !member.permissions.has(PermissionFlagsBits.MentionEveryone)) {
    await message.delete().catch(() => {});
    await warnUser(member, message.channel, 'Không được tag @everyone/@here!');
    return;
  }

  // 4. Chống spam flood nhẹ (5 tin / 7 giây)
  const arr = (spamMap.get(member.id) || []).filter(t => now - t < 7000);
  arr.push(now);
  spamMap.set(member.id, arr);
  if (arr.length >= 5) {
    await message.delete().catch(() => {});
    await warnUser(member, message.channel, 'Spam tin nhắn quá nhanh!');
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

  channel.send(`${member}, ${reason} (Cảnh báo ${rec.count}/2)`)
    .then(m => setTimeout(() => m.delete().catch(() => {}), 5000)).catch(() => {});

  if (rec.count >= 2) {
    warnMap.delete(member.id);
    if (member.moderatable) {
      member.timeout(10 * 60 * 1000, reason).catch(() => {});
    }
  }
}

// ====== BẮT BAN NATIVE (ANTI-NUKE BAN HÀNG LOẠT) ======
client.on('guildBanAdd', async (ban) => {
  try {
    const guild = ban.guild;
    const res = await findAuditExecutor(guild, AuditLogEvent.MemberBanAdd, ban.user.id, 12000, false);
    if (!res) return;
    const exec = res.executor;
    if (exec.id === client.user.id || isTongChu(exec)) return;

    const nuke = trackAnomaly(guild, exec.id, 'ban', 2, ANOMALY_WINDOW_MS);
    if (nuke) {
      await handleAnomaly(guild, exec, `Ban liên tiếp nhiều người (Nghi vấn Nuke) - nạn nhân gần nhất: ${ban.user.tag}`, true);
    } else {
      await sendExileReport(guild, {
        target: ban.user,
        reason: `Bị ${exec.user.tag} ban (Lý do: ${res.entry.reason || 'Không rõ'})`,
        action: isProtectedMember(exec) ? 'CẢNH BÁO BAN (CHỜ TÔNG CHỦ)' : 'CẢNH BÁO BAN KHÔNG QUA TÔNG CHỦ',
        actorTag: 'Hệ Thống Giám Sát',
        protectedCase: true
      });
    }
  } catch {}
});

// ====== CHỐNG NUKE KÊNH ======
client.on('channelDelete', async (channel) => {
  if (!channel.guild) return;
  const res = await findAuditExecutor(channel.guild, AuditLogEvent.ChannelDelete, channel.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;

  if (isProtectedMember(exec)) {
    await sendExileReport(channel.guild, {
      target: exec.user, reason: `Xóa kênh ${channel.name}`,
      action: 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)', actorTag: 'Hệ Thống Giám Sát', protectedCase: true
    });
    return;
  }

  const anomaly = trackAnomaly(channel.guild, exec.id, 'channelDelete', 2, ANOMALY_WINDOW_MS);
  if (anomaly) {
    await handleAnomaly(channel.guild, exec, `Xóa liên tiếp nhiều kênh (gần nhất: ${channel.name})`, true);
  } else {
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
  if (exec.id === client.user.id || isTongChu(exec)) return;

  const anomaly = trackAnomaly(channel.guild, exec.id, 'channelCreate', 4, ANOMALY_WINDOW_MS);
  if (anomaly) {
    await handleAnomaly(channel.guild, exec, 'Tạo kênh hàng loạt bất thường (Nghi vấn Spam/Nuke)', false);
  }
});

// ====== CHỐNG NUKE ROLE & NÂNG QUYỀN ======
client.on('roleDelete', async (role) => {
  const res = await findAuditExecutor(role.guild, AuditLogEvent.RoleDelete, role.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;

  if (isProtectedMember(exec)) {
    await sendExileReport(role.guild, {
      target: exec.user, reason: `Xóa role ${role.name}`,
      action: 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)', actorTag: 'Hệ Thống Giám Sát', protectedCase: true
    });
    return;
  }

  const anomaly = trackAnomaly(role.guild, exec.id, 'roleDelete', 2, ANOMALY_WINDOW_MS);
  if (anomaly) {
    await handleAnomaly(role.guild, exec, `Xóa liên tiếp nhiều role (gần nhất: ${role.name})`, true);
  } else {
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
  if (exec.id === client.user.id || isTongChu(exec)) return;

  const anomaly = trackAnomaly(role.guild, exec.id, 'roleCreate', 3, ANOMALY_WINDOW_MS);
  if (anomaly) {
    await handleAnomaly(role.guild, exec, 'Tạo role hàng loạt bất thường', false);
  }
});

client.on('roleUpdate', async (oldRole, newRole) => {
  const dangerous = [
    PermissionFlagsBits.Administrator,
    PermissionFlagsBits.ManageGuild,
    PermissionFlagsBits.ManageRoles,
    PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.BanMembers,
    PermissionFlagsBits.KickMembers
  ];
  const becameDangerous = dangerous.some(p => !oldRole.permissions.has(p) && newRole.permissions.has(p));
  if (!becameDangerous) return;

  const res = await findAuditExecutor(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id, 12000, false);
  if (!res) return;
  const exec = res.executor;
  if (exec.id === client.user.id || isTongChu(exec)) return;

  // Tự động hoàn tác quyền nguy hiểm
  const safePerms = [...oldRole.permissions].filter(p => !dangerous.includes(p));
  await newRole.setPermissions(safePerms).catch(() => {});

  await sendExileReport(newRole.guild, {
    target: exec.user,
    reason: `Cố nâng quyền nguy hiểm cho role **${newRole.name}** — Đã tự động hoàn tác!`,
    action: isProtectedMember(exec) ? 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)' : 'CHẶN NÂNG QUYỀN + XỬ LÝ',
    actorTag: 'Hệ Thống Giám Sát',
    protectedCase: isProtectedMember(exec)
  });

  if (!isProtectedMember(exec)) {
    await safePunishMember(newRole.guild, exec, 'ban', `Cố nâng quyền nguy hiểm cho role ${newRole.name}`, 'Hệ Thống Giám Sát');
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

    // Gỡ role nguy hiểm vừa cấp trái phép
    for (const r of added.values()) {
      if (r.permissions.has(PermissionFlagsBits.Administrator) || /trưởng lão|hộ pháp|chấp pháp|tông chủ/i.test(r.name)) {
        await newMember.roles.remove(r).catch(() => {});
      }
    }

    await sendExileReport(newMember.guild, {
      target: exec.user,
      reason: `Cố cấp role cao (${added.map(r => r.name).join(', ')}) cho ${newMember.user.tag} trái phép`,
      action: isProtectedMember(exec) ? 'CẢNH BÁO (ĐỐI TƯỢNG BẢO VỆ)' : 'GỠ ROLE + XỬ LÝ',
      actorTag: 'Hệ Thống Giám Sát',
      protectedCase: isProtectedMember(exec)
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
      actorTag: 'Hệ Thống Giám Sát',
      protectedCase: isProtectedMember(exec)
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

client.login(process.env.TOKEN);
