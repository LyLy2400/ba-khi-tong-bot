const {
  Client, GatewayIntentBits, SlashCommandBuilder, EmbedBuilder,
  ChannelType, PermissionFlagsBits, ActionRowBuilder, ButtonBuilder,
  ButtonStyle, ActivityType
} = require('discord.js');
const express = require('express');

// ====== WEB KEEP-ALIVE 24/7 ======
const app = express();
app.get('/', (req, res) => res.send('🐉 Hệ Thống Bá Khí đang vận công 24/7!'));
const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Web keep-alive cổng ${port}`));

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
const WELCOME_ROLE_NAME = process.env.WELCOME_ROLE_NAME || 'Phàm Nhân';
const tempVoices = new Map();
const spamMap = new Map();

// ====== KHO CÂU TRẢ LỜI CỦA HỆ THỐNG BÁ KHÍ ======
const REPLIES = [
  {
    keywords: ['chào', 'hello', 'hi', 'hí'],
    replies: [
      '🐉 Bản tọa chào đạo hữu! Hôm nay đã tu luyện chưa?',
      'Khí phách Bá Khí Tông không cho phép cúi đầu. Chào ngươi!',
      '🐉 Ngươi đến tìm bản tọa có việc gì?'
    ]
  },
  {
    keywords: ['bá khí', 'ba khi'],
    replies: [
      '🐉 Bá Khí xuất, vạn pháp thần phục!',
      'Không tu đạo, tu khí phách. Không cầu xin trời, tự mình thành trời!',
      '🩸 Kẻ nào dám cản đường Bá Khí Tông?'
    ]
  },
  {
    keywords: ['tu luyện', 'tu tiên', 'cảnh giới'],
    replies: [
      '🧘 Muốn mạnh thì phải tu. Ngồi xuống nhập định đi!',
      '⚡ Tu khí trước, tu cảnh giới sau. Đừng nóng vội!',
      '🔥 Hệ thống tu tiên đang được khai mở, đạo hữu chờ chút nhé.'
    ]
  },
  {
    keywords: ['tông chủ', 'chủ tông'],
    replies: [
      '👑 Tông Chủ đang bế quan, chưa xuất quan đâu!',
      '🩸 Muốn gặp Tông Chủ? Phải qua võ đài trước đã!'
    ]
  },
  {
    keywords: ['đệ tử', 'thành viên'],
    replies: [
      '🐉 Bá Khí Tông luôn mở cửa đón người có khí phách!',
      '🪷 Vào kênh giới thiệu để bái sư nhập môn nhé!'
    ]
  }
];
const MENTION_REPLIES = [
  '🐉 Ngươi gọi bản tọa? Có chuyện gì?',
  '🩸 Bá Khí Tông có mặt! Ngươi muốn hỏi gì?',
  '⚡ Hệ Thống Bá Khí đang vận công, nói nhanh lên!',
  '🐉 Dùng lệnh `/help` để xem bản tọa làm được gì nhé!'
];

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
  new SlashCommandBuilder().setName('clear').setDescription('Xóa tin nhắn (Mod)').setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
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
      console.log('⚠️ Chưa có GUILD_ID, lệnh đăng ký global.');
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

// ====== CHÀO MỪNG + AUTO ROLE ======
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
        .setDescription(`Chào mừng ${member} đã bước chân vào **Bá Khí Tông**!\nHãy giới thiệu bản thân tại ${ch} để nhận role tu hành.`)
        .setThumbnail(member.user.displayAvatarURL());
      ch.send({ embeds: [embed] }).catch(() => {});
    }
  } catch (e) {}
});

// ====== TEMP VOICE (TẠO ĐỘNG PHÙ) ======
client.on('voiceStateUpdate', async (oldState, newState) => {
  try {
    const guild = newState.guild || oldState.guild;
    const member = newState.member || oldState.member;

    // 1. Khi có người vào kênh mồi "Tạo-Động-Phù" hoặc "Tạo-Phòng"
    if (newState.channel) {
      const chName = newState.channel.name || '';
      console.log(`[VOICE] ${member?.user?.tag} vào kênh: ${chName}`);

      if (member && !member.user.bot && (chName.includes('Tạo-Động-Phù') || chName.includes('Tạo-Phòng') || chName.includes('Tạo-Động'))) {
        const parent = newState.channel.parent;

        // Nếu member đang ở trong 1 phòng tạm cũ thì xóa phòng cũ đó trước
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

        console.log(`✅ Đã tạo Động Phù: ${room.name}`);
        tempVoices.set(room.id, member.id);
        await member.voice.setChannel(room).catch(err => console.error('Lỗi kéo vào phòng:', err.message));
      }
    }

    // 2. Khi có người rời phòng tạm -> nếu phòng trống thì xóa
    if (oldState.channel && tempVoices.has(oldState.channel.id)) {
      const ch = oldState.channel;
      if (ch.members.size === 0) {
        console.log(`🧹 Xóa Động Phù trống: ${ch.name}`);
        tempVoices.delete(ch.id);
        await ch.delete().catch(() => {});
      }
    }
  } catch (err) {
    console.error('❌ LỖI TEMP VOICE:', err);
  }
});

// ====== CHỐNG SPAM + TRẢ LỜI TIN NHẮN ======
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

  if (message.mentions.has(client.user)) {
    const lower = content.toLowerCase();
    let matched = null;
    for (const item of REPLIES) {
      if (item.keywords.some(k => lower.includes(k))) {
        matched = item.replies[Math.floor(Math.random() * item.replies.length)];
        break;
      }
    }
    const reply = matched || MENTION_REPLIES[Math.floor(Math.random() * MENTION_REPLIES.length)];
    await message.reply(reply).catch(() => {});
    return;
  }

  if (content.length <= 80) {
    const lower = content.toLowerCase();
    for (const item of REPLIES) {
      if (item.keywords.some(k => lower.includes(k))) {
        const reply = item.replies[Math.floor(Math.random() * item.replies.length)];
        await message.reply(reply).catch(() => {});
        return;
      }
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

  if (cmd === 'help') {
    const embed = new EmbedBuilder()
      .setTitle('🐉 HỆ THỐNG BÁ KHÍ — HƯỚNG DẪN')
      .setColor(0xE74C3C)
      .setDescription('Hệ Thống Bá Khí — quản lý 24/7 của Bá Khí Tông.')
      .addFields(
        { name: 'Tiện ích', value: '`/help` `/ping` `/serverinfo` `/userinfo` `/homnay` `/poll`' },
        { name: 'Quản trị (Mod)', value: '`/clear` `/kick` `/ban` `/timeout` `/slowmode`' },
        { name: 'Admin', value: '`/setuprole` `/setupstats` `/say`' },
        { name: 'Trò chuyện', value: 'Tag `@Hệ Thống Bá Khí` hoặc nói `chào`, `bá khí`, `tu luyện`...' },
        { name: 'Tự động', value: 'Chào mừng + auto role\nThống kê kênh voice (10 phút/lần)\nTạo Động Phù riêng khi vào kênh `➕ | Tạo-Động-Phù`\nChống spam/link cơ bản' }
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

  if (cmd === 'clear') {
    const n = interaction.options.getInteger('soluong');
    await interaction.channel.bulkDelete(n, true).catch(() => {});
    return interaction.reply({ content: `🧹 Đã xóa ${n} tin nhắn.`, ephemeral: true });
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
    const roleNames = ['Bá Khí Vệ', 'Đan Sư', 'Kiếm Tu', 'Phù Tu', 'Linh Sủng Sư'];
    const roles = roleNames.map(n => interaction.guild.roles.cache.find(r => r.name === n)).filter(Boolean);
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
