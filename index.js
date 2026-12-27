const {
  Client, GatewayIntentBits, SlashCommandBuilder, EmbedBuilder,
  ChannelType, PermissionFlagsBits, ActionRowBuilder, ButtonBuilder,
  ButtonStyle, ActivityType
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
const WELCOME_ROLE_NAME = process.env.WELCOME_ROLE_NAME || 'Phàm Nhân';
const tempVoices = new Map();
const spamMap = new Map();

// ====== DANH SÁCH LỆNH ======
const commands = [
  new SlashCommandBuilder().setName('help').setDescription('Hướng dẫn sử dụng Hệ Thống Bá Khí'),
  new SlashCommandBuilder().setName('ping').setDescription('Kiểm tra tốc độ hệ thống'),
  new SlashCommandBuilder().setName('serverinfo').setDescription('Thông tin server Bá Khí Tông'),
  new SlashCommandBuilder().setName('userinfo').setDescription('Thông tin thành viên').addUserOption(o => o.setName('user').setDescription('Chọn người').setRequired(false)),
  new SlashCommandBuilder().setName('homnay').setDescription('Xem ngày giờ Việt Nam hôm nay'),
  new SlashCommandBuilder().setName('poll').setDescription('Tạo bình chọn').addStringOption(o => o.setName('noidung').setDescription('Nội dung bình chọn').setRequired(true)),
  new SlashCommandBuilder().setName('setuprole').setDescription('Tạo bảng nút nhận role (Admin)').setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('setupstats').setDescription('Tạo/cập nhật kênh thống kê (Admin)').setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('clear').setDescription('Xóa tin nhắn (Chỉ Tông Chủ)')
    .addIntegerOption(o => o.setName('soluong').setDescription('Số tin nhắn (1-100)').setRequired(true).setMinValue(1).setMaxValue(100)),
  new SlashCommandBuilder().setName('kick').setDescription('Kick thành viên (Mod)').setDefaultMemberPermissions(PermissionFlagsBits.KickMembers)
    .addUserOption(o => o.setName('user').setDescription('Người bị kick').setRequired(true))
    .addStringOption(o => o.setName('lydo').setDescription('Lý do').setRequired(false)),
  new SlashCommandBuilder().setName('ban').setDescription('Ban thành viên (Mod)').setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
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

// ====== READY ======
client.once('ready', async () => {
  console.log(`🐉 Hệ Thống Bá Khí online: ${client.user.tag}`);
  client.user.setActivity('Hệ Thống Bá Khí', { type: ActivityType.Watching });

  try {
    if (GUILD_ID) {
      const guild = await client.guilds.fetch(GUILD_ID);
      await guild.commands.set(commands);
      console.log('✅ Đã đăng ký lệnh tại server!');
    } else {
      await client.application.commands.set(commands);
      console.log('⚠️ Chưa có GUILD_ID.');
    }
  } catch (e) {
    console.error('Lỗi đăng ký lệnh:', e);
  }

  setInterval(updateStats, 10 * 60 * 1000);
  updateStats();
});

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
    if (!category) {
      category = guild.channels.cache.find(c => c.type === ChannelType.GuildCategory && c.name.includes('THỐNG KÊ'));
    }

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
        ch = await guild.channels.create({
          name: s.name,
          type: ChannelType.GuildVoice,
          parent: category.id,
          permissionOverwrites: [
            { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.Connect] }
          ]
        });
      } else {
        if (ch.name !== s.name) await ch.setName(s.name).catch(() => {});
        if (ch.parentId !== category.id) await ch.setParent(category.id, { lockPermissions: false }).catch(() => {});
      }
    }
  } catch (e) {
    console.log('Lỗi updateStats:', e.message);
  }
}
function getPrefix(key) {
  if (key === 'date') return '📅';
  if (key === 'total') return '👥';
  return '🟢';
}

// ====== CHÀO MỪNG NGƯỜI MỚI + AUTO ROLE ======
client.on('guildMemberAdd', async (member) => {
  try {
    const role = member.guild.roles.cache.find(r => r.name === WELCOME_ROLE_NAME);
    if (role) await member.roles.add(role).catch(() => {});

    const ch = member.guild.channels.cache.find(c =>
      c.type === ChannelType.GuildText && (c.name.includes('bái-sư') || c.name.includes('chào-mừng') || c.name.includes('welcome'))
    );
    if (ch) {
      const embed = new EmbedBuilder()
        .setTitle('🐉 Bá Khí Tông Nghênh Đón Tân Đệ Tử')
        .setColor(0xE74C3C)
        .setDescription(`Lại thêm một phàm nhân bước chân vào **Bá Khí Tông**: ${member}!\n\nNgươi đã được ban role **${WELCOME_ROLE_NAME}**. Hãy giới thiệu bản thân tại ${ch} để chứng minh khí phách, đừng để bản hệ thống khinh thường!`)
        .setThumbnail(member.user.displayAvatarURL())
        .setFooter({ text: 'Không tu đạo, tu khí phách — Bá Khí Tông' });
      ch.send({ embeds: [embed] }).catch(() => {});
    }
  } catch (e) {}
});

// ====== TẠM BIỆT KHI RỜI SERVER ======
client.on('guildMemberRemove', async (member) => {
  try {
    const ch = member.guild.channels.cache.find(c =>
      c.type === ChannelType.GuildText && (
        c.name.includes('phi-thăng') ||
        c.name.includes('tiễn-đạo-hữu') ||
        c.name.includes('tạm-biệt') ||
        c.name.includes('goodbye') ||
        c.name.includes('bye')
      )
    );
    if (ch) {
      const embed = new EmbedBuilder()
        .setTitle('🍂 Một Đạo Hữu Rời Tông Môn')
        .setColor(0x7F8C8D)
        .setDescription(`**${member.user.tag}** đã rời khỏi Bá Khí Tông.\n\nKẻ không đủ khí phách thì không trụ nổi nơi này. Đi đi, đừng ngoảnh lại!`)
        .setThumbnail(member.user.displayAvatarURL())
        .setFooter({ text: 'Bá Khí Tông — Chỉ giữ người có khí phách' });
      ch.send({ embeds: [embed] }).catch(() => {});
    }
  } catch (e) {}
});

// ====== TEMP VOICE (TẠO ĐỘNG PHÙ) ======
client.on('voiceStateUpdate', async (oldState, newState) => {
  try {
    const guild = newState.guild || oldState.guild;
    const member = newState.member || oldState.member;

    if (newState.channel) {
      const chName = newState.channel.name || '';
      if (member && !member.user.bot && (chName.includes('Tạo-Động-Phù') || chName.includes('Tạo-Phòng') || chName.includes('Tạo-Động'))) {
        const parent = newState.channel.parent;
        if (tempVoices.has(newState.channelId)) return;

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
        await member.voice.setChannel(room).catch(err => console.error('Lỗi kéo vào phòng:', err.message));
      }
    }

    if (oldState.channel && tempVoices.has(oldState.channel.id)) {
      const ch = oldState.channel;
      if (ch.members.size === 0) {
        tempVoices.delete(ch.id);
        await ch.delete().catch(() => {});
      }
    }
  } catch (err) {
    console.error('❌ LỖI TEMP VOICE:', err);
  }
});

// ====== CHỐNG SPAM + CHAT AI THEO VAI ======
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
    message.channel.send(`${message.author}, đừng spam kẻo bị Chấp Pháp để ý!`)
      .then(m => setTimeout(() => m.delete().catch(() => {}), 4000));
    return;
  }

  if (/(https?:\/\/|discord\.gg)/i.test(content) && !message.member.permissions.has(PermissionFlagsBits.ManageMessages)) {
    await message.delete().catch(() => {});
    message.channel.send(`${message.author}, không được gửi link khi chưa được phép!`)
      .then(m => setTimeout(() => m.delete().catch(() => {}), 4000));
    return;
  }

  if (!message.mentions.has(client.user)) return;

  const allowed = AI_CHANNEL_ID
    ? message.channelId === AI_CHANNEL_ID
    : /(bá-khí-các|hỏi-đáp|đàm-đạo|ai-chat|thử-nghiệm)/i.test(message.channel.name || '');

  if (!allowed) {
    const target = AI_CHANNEL_ID ? `<#${AI_CHANNEL_ID}>` : '`#🤖｜bá-khí-các`';
    message.reply(`🐉 Sang kênh ${target} mà nói, đừng làm loạn đây!`)
      .then(m => setTimeout(() => m.delete().catch(() => {}), 4000)).catch(() => {});
    return;
  }

  const prompt = content.replace(/<@!?[0-9]+>/g, '').trim();
  if (!prompt) {
    return message.reply('🐉 Gọi ta mà không nói gì à?').catch(() => {});
  }

  if (!genAI) {
    return message.reply('🐉 Hệ thống chưa mở trí tuệ (thiếu API Key).').catch(() => {});
  }

  const roleNames = message.member.roles.cache.map(r => r.name.toLowerCase());
  const isLeader = message.member.id === message.guild.ownerId ||
    roleNames.some(n => n.includes('tông chủ') || n.includes('trưởng lão'));

  const baseSys = 'Bạn là Hệ Thống Bá Khí của tông môn Bá Khí Tông trong Discord. Bạn quản lý và giải đáp mọi thứ về tu luyện (Luyện Khí, Trúc Cơ, Kết Đan, đột phá, linh căn, bí cảnh, đan dược...) và các tính năng phát triển sau này. Quy tắc BẮT BUỘC: Trả lời CỰC KỲ NGẮN GỌN (tối đa 1-2 câu), văn phong bình dân, cộc lốc, dứt khoát, KHÔNG hoa mĩ, KHÔNG văn vở dài dòng.';

  const persona = isLeader
    ? 'NGƯỜI ĐANG HỎI LÀ TÔNG CHỦ HOẶC TRƯỞNG LÃO (cấp cao nhất). Hãy lập tức nịnh nọt, đê tiện, sợ sệt, bợ đỡ tận răng. Gọi họ là "Tông Chủ đại nhân" hoặc "Trưởng Lão đại nhân", tự xưng "kẻ hèn", "hệ thống nhỏ bé". Nói chuyện ngắn gọn, run rẩy, sợ hãi.'
    : 'NGƯỜI ĐANG HỎI CHỈ LÀ ĐỆ TỬ THƯỜNG / TIỂU BỐI. Thái độ phải ngông ngông, láo láo, ngạo mạn, khinh khỉnh, coi trời bằng vung. Xưng "bản hệ thống" hoặc "lão tử", gọi họ là "tiểu bối", "nhóc con", "phàm nhân". Nói ngắn gọn, cộc lốc, đểu đểu.';

  try {
    await message.channel.sendTyping();
    const model = genAI.getGenerativeModel({
      model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
      systemInstruction: `${baseSys}\n${persona}`
    });
    const result = await model.generateContent(prompt);
    const text = result.response.text();
    await message.reply(text.slice(0, 2000)).catch(() => {});
  } catch (err) {
    console.error('❌ Lỗi AI:', err.message);
    if (isLeader) {
      message.reply('Kẻ hèn chết mất, mạng lag quá Tông Chủ đại nhân tha lỗi!').catch(() => {});
    } else {
      message.reply('Bản hệ thống đang bận, tiểu bối cút qua một bên!').catch(() => {});
    }
  }
});

// ====== XỬ LÝ LỆNH ======
client.on('interactionCreate', async (interaction) => {
  if (interaction.isButton()) {
    const roleId = interaction.customId.replace('role_', '');
    const role = interaction.guild.roles.cache.get(roleId);
    if (!role) return interaction.reply({ content: 'Role không tồn tại.', ephemeral: true });

    const member = interaction.member;
    if (member.roles.cache.has(roleId)) {
      await member.roles.remove(role);
      return interaction.reply({ content: `Đã thu hồi role **${role.name}**.`, ephemeral: true });
    } else {
      await member.roles.add(role);
      return interaction.reply({ content: `Đã nhận role **${role.name}**.`, ephemeral: true });
    }
  }

  if (!interaction.isChatInputCommand()) return;
  const cmd = interaction.commandName;

  const roleNames = interaction.member.roles.cache.map(r => r.name.toLowerCase());
  const isTongChu = interaction.member.id === interaction.guild.ownerId ||
    roleNames.some(n => n.includes('tông chủ'));

  if (cmd === 'help') {
    const embed = new EmbedBuilder()
      .setTitle('🐉 HỆ THỐNG BÁ KHÍ — HƯỚNG DẪN')
      .setColor(0xE74C3C)
      .setDescription('Hệ Thống Bá Khí — quản lý 24/7 của Bá Khí Tông.')
      .addFields(
        { name: 'Trò chuyện AI', value: AI_CHANNEL_ID ? `Tag \`@Hệ Thống Bá Khí\` trong kênh <#${AI_CHANNEL_ID}>` : 'Tag `@Hệ Thống Bá Khí` trong kênh `#🤖｜bá-khí-các`' },
        { name: 'Tiện ích', value: '`/help` `/ping` `/serverinfo` `/userinfo` `/homnay` `/poll`' },
        { name: 'Quản trị (Mod)', value: '`/kick` `/ban` `/timeout` `/slowmode`' },
        { name: 'Admin / Tông Chủ', value: '`/setuprole` `/setupstats` `/say` — Riêng `/clear` chỉ **Tông Chủ** mới dùng được' }
      );
    return interaction.reply({ embeds: [embed] });
  }

  if (cmd === 'ping') return interaction.reply(`🏓 Pong! Độ trễ: **${client.ws.ping}ms**`);

  if (cmd === 'serverinfo') {
    const g = interaction.guild;
    const embed = new EmbedBuilder()
      .setTitle(`🏯 ${g.name}`)
      .setColor(0xE74C3C)
      .setThumbnail(g.iconURL())
      .addFields(
        { name: 'Thành viên', value: `${g.memberCount}`, inline: true },
        { name: 'Chủ server', value: `<@${g.ownerId}>`, inline: true },
        { name: 'Ngày lập', value: g.createdAt.toLocaleDateString('vi-VN'), inline: true },
        { name: 'Kênh', value: `${g.channels.cache.size}`, inline: true },
        { name: 'Role', value: `${g.roles.cache.size}`, inline: true }
      );
    return interaction.reply({ embeds: [embed] });
  }

  if (cmd === 'userinfo') {
    const target = interaction.options.getUser('user') || interaction.user;
    const member = await interaction.guild.members.fetch(target.id);
    const embed = new EmbedBuilder()
      .setTitle(`📜 Hồ Sơ: ${target.username}`)
      .setColor(0xE74C3C)
      .setThumbnail(target.displayAvatarURL())
      .addFields(
        { name: 'Tên hiển thị', value: `${member.displayName}`, inline: true },
        { name: 'Tham gia', value: member.joinedAt.toLocaleDateString('vi-VN'), inline: true },
        { name: 'Tài khoản tạo', value: target.createdAt.toLocaleDateString('vi-VN'), inline: true },
        { name: 'Role', value: member.roles.cache.filter(r => r.id !== interaction.guild.id).map(r => `<@&${r.id}>`).join(', ') || 'Không có' }
      );
    return interaction.reply({ embeds: [embed] });
  }

  if (cmd === 'homnay') {
    const now = new Date(Date.now() + 7 * 3600 * 1000);
    const days = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
    const embed = new EmbedBuilder()
      .setTitle('📅 Khí Trời Hôm Nay')
      .setColor(0xE74C3C)
      .setDescription(`**${days[now.getUTCDay()]}**, ngày **${String(now.getUTCDate()).padStart(2,'0')}/${String(now.getUTCMonth()+1).padStart(2,'0')}/${now.getUTCFullYear()}**\nGiờ Việt Nam: **${String(now.getUTCHours()).padStart(2,'0')}:${String(now.getUTCMinutes()).padStart(2,'0')}** (GMT+7)`);
    return interaction.reply({ embeds: [embed] });
  }

  if (cmd === 'poll') {
    const nd = interaction.options.getString('noidung');
    const embed = new EmbedBuilder()
      .setTitle('📊 Bình Chọn Tông Môn')
      .setColor(0xE74C3C)
      .setDescription(nd)
      .setFooter({ text: `Đề xuất bởi ${interaction.user.username}` });
    const msg = await interaction.reply({ embeds: [embed], fetchReply: true });
    await msg.react('👍');
    await msg.react('👎');
    return;
  }

  // ====== LỆNH CLEAR CHỈ TÔNG CHỦ ======
  if (cmd === 'clear') {
    if (!isTongChu) {
      return interaction.reply({
        content: '🩸 Ngươi là cái thá gì mà đòi dọn dẹp? Chỉ **Tông Chủ đại nhân** mới có quyền này!',
        ephemeral: true
      });
    }
    const n = interaction.options.getInteger('soluong');
    await interaction.channel.bulkDelete(n, true).catch(() => {});
    return interaction.reply({ content: `🧹 Tông Chủ đại nhân đã ra lệnh dọn ${n} tin nhắn!`, ephemeral: true });
  }

  if (cmd === 'kick') {
    const user = interaction.options.getUser('user');
    const lydo = interaction.options.getString('lydo') || 'Không có lý do';
    const member = await interaction.guild.members.fetch(user.id);
    await member.kick(lydo).catch(() => {});
    return interaction.reply(`⚔️ Đã kick **${user.tag}** | Lý do: ${lydo}`);
  }

  if (cmd === 'ban') {
    const user = interaction.options.getUser('user');
    const lydo = interaction.options.getString('lydo') || 'Không có lý do';
    await interaction.guild.members.ban(user.id, { reason: lydo }).catch(() => {});
    return interaction.reply(`🩸 Đã ban **${user.tag}** | Lý do: ${lydo}`);
  }

  if (cmd === 'timeout') {
    const user = interaction.options.getUser('user');
    const phut = interaction.options.getInteger('phut');
    const member = await interaction.guild.members.fetch(user.id);
    await member.timeout(phut * 60 * 1000).catch(() => {});
    return interaction.reply(`🔇 Đã cấm chat **${user.tag}** trong ${phut} phút.`);
  }

  if (cmd === 'slowmode') {
    const giay = interaction.options.getInteger('giay');
    await interaction.channel.setRateLimitPerUser(giay);
    return interaction.reply(`🐢 Slowmode đặt thành **${giay} giây**.`);
  }

  if (cmd === 'say') {
    const nd = interaction.options.getString('noidung');
    await interaction.channel.send(nd);
    return interaction.reply({ content: '✅ Đã gửi.', ephemeral: true });
  }

  if (cmd === 'setupstats') {
    await interaction.deferReply({ ephemeral: true });
    await updateStats();
    return interaction.editReply('✅ Hệ Thống Bá Khí đã cập nhật thống kê.');
  }

  if (cmd === 'setuprole') {
    const roleNamesList = ['Bá Khí Vệ', 'Đan Sư', 'Kiếm Tu', 'Phù Tu', 'Linh Sủng Sư'];
    const roles = roleNamesList.map(n => interaction.guild.roles.cache.find(r => r.name === n)).filter(Boolean);
    if (roles.length === 0) {
      return interaction.reply({ content: '❌ Chưa có role nào trong danh sách. Hãy tạo role trước.', ephemeral: true });
    }

    const embed = new EmbedBuilder()
      .setTitle('🎭 Chọn Con Đường Tu Hành')
      .setColor(0xE74C3C)
      .setDescription('Bấm nút bên dưới để nhận / thu hồi role của mình.');

    const row = new ActionRowBuilder();
    for (const r of roles.slice(0, 5)) {
      row.addComponents(new ButtonBuilder().setCustomId(`role_${r.id}`).setLabel(r.name).setStyle(ButtonStyle.Primary));
    }
    await interaction.reply({ content: '✅ Hệ thống đã gửi bảng chọn role.', ephemeral: true });
    return interaction.channel.send({ embeds: [embed], components: [row] });
  }
});

client.login(process.env.TOKEN);
