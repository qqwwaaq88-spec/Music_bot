'use strict';
require('dotenv').config();

const {
  Client,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  PermissionsBitField,
  REST,
  Routes,
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require('discord.js');
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState,
  NoSubscriberBehavior,
  StreamType,
} = require('@discordjs/voice');
const { spawn, execFile, execFileSync } = require('child_process');

try {
  process.env.FFMPEG_PATH = process.env.FFMPEG_PATH || require('ffmpeg-static');
} catch {
  /* إذا لم تتوفر ffmpeg-static سنعتمد على ffmpeg المثبّت في النظام */
}

// ───────────────────────── الإعدادات ─────────────────────────
const PREFIX = '.';
const BOT_NAME = 'Music';
const TOKEN = (process.env.DISCORD_TOKEN || '').trim();
const IDLE_LEAVE_MS = 5 * 60 * 1000; // الخروج من القناة بعد 5 دقائق من انتهاء الأغاني
const MAX_QUEUE = 200;
const MAX_PLAYLIST_ITEMS = 50;
const COLOR = 0x5865f2;
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const YTDLP_COOKIES = (process.env.YTDLP_COOKIES || '').trim();
const YTDLP_FORMAT = (process.env.YTDLP_FORMAT || '140/251/bestaudio/best').trim();

// نتحقق من وجود yt-dlp ومن دعمه لـ --js-runtimes (يحتاجه YouTube حالياً مع Node)
let YTDLP_BASE_ARGS = ['--no-warnings', '--no-cache-dir'];
try {
  const help = execFileSync(YTDLP, ['--help'], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  if (help.includes('--js-runtimes')) YTDLP_BASE_ARGS = [...YTDLP_BASE_ARGS, '--js-runtimes', 'node'];
} catch {
  console.error('❌ لم أجد yt-dlp. ثبّته أولاً (في Termux: pkg install yt-dlp أو pip install -U yt-dlp) ثم أعد التشغيل.');
  process.exit(1);
}

const COOKIES_FILE = require('path').join(__dirname, 'cookies.txt');
const cookieSource = YTDLP_COOKIES || (require('fs').existsSync(COOKIES_FILE) ? COOKIES_FILE : '');
if (cookieSource) {
  YTDLP_BASE_ARGS = [...YTDLP_BASE_ARGS, '--cookies', cookieSource];
  console.log('✅ yt-dlp: تم تفعيل ملف الكوكيز');
}

if (!TOKEN || TOKEN === 'PUT_YOUR_TOKEN_HERE') {
  console.error('❌ لم يتم العثور على التوكن. افتح ملف .env وضع التوكن في DISCORD_TOKEN ثم أعد التشغيل.');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
});

/** حالة التشغيل لكل سيرفر */
const states = new Map();

class UserError extends Error {}

// ───────────────────────── أدوات مساعدة ─────────────────────────
const say = (msg, content) =>
  msg.reply({ content, allowedMentions: { repliedUser: false } });

const sayEmbed = (msg, embed) =>
  msg.reply({ embeds: [embed], allowedMentions: { repliedUser: false } });

function fmt(sec) {
  if (!sec) return 'بث مباشر';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const mm = String(m).padStart(h ? 2 : 1, '0');
  const rr = String(r).padStart(2, '0');
  return h ? `${h}:${mm}:${rr}` : `${mm}:${rr}`;
}

function cut(text, max) {
  const t = String(text || '');
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function loopLabel(mode) {
  if (mode === 'song') return 'تكرار الأغنية 🔂';
  if (mode === 'queue') return 'تكرار القائمة 🔁';
  return 'متوقف';
}

function isUrl(input) {
  return /^https?:\/\//i.test(String(input || '').trim());
}

function isPlaylistUrl(input) {
  try {
    const u = new URL(input);
    return u.searchParams.has('list') || /playlist/i.test(u.pathname);
  } catch {
    return false;
  }
}

// ───────────────────────── yt-dlp ─────────────────────────
function lastLine(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : '';
}

/** يجلب معلومات رابط أو قائمة أو بحث بصيغة JSON */
function ytdlpJson(args) {
  return new Promise((resolve, reject) => {
    execFile(
      YTDLP,
      [...YTDLP_BASE_ARGS, ...args],
      { maxBuffer: 50 * 1024 * 1024, timeout: 60_000 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(lastLine(stderr) || err.message));
        try {
          resolve(JSON.parse(stdout));
        } catch (e) {
          reject(e);
        }
      },
    );
  });
}

function trackFromInfo(j, requestedBy) {
  const url =
    j.webpage_url ||
    j.url ||
    (j.id && j.ie_key === 'Youtube' ? `https://www.youtube.com/watch?v=${j.id}` : null);
  return {
    title: j.title || 'بدون عنوان',
    artist: j.artist || j.uploader || j.channel || 'غير معروف',
    url,
    duration: j.duration || 0,
    thumbnail: j.thumbnail || (j.thumbnails?.length ? j.thumbnails[j.thumbnails.length - 1].url : null),
    requestedBy,
    source: j.extractor_key || j.ie_key || 'YouTube',
  };
}

/** محاولة واحدة لجلب الصوت بعميل YouTube محدد */
function tryYtdlpStream(url, clientName) {
  const clientArgs = clientName === 'default' ? [] : ['--extractor-args', `youtube:player_client=${clientName}`];
  const proc = spawn(
    YTDLP,
    [
      ...YTDLP_BASE_ARGS,
      ...clientArgs,
      '--force-ipv4',
      '--no-playlist',
      '-f',
      YTDLP_FORMAT,
      '-o',
      '-',
      '--quiet',
      '--',
      url,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let errText = '';
  proc.stderr.on('data', (d) => {
    errText = (errText + d).slice(-2000);
  });

  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const fail = (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        proc.kill('SIGKILL');
      } catch {}
      reject(e);
    };
    timer = setTimeout(() => fail(new Error('انتهت مهلة الاتصال بالمصدر')), 30_000);

    proc.once('error', (e) => fail(new Error(e.code === 'ENOENT' ? 'yt-dlp غير مثبّت' : e.message)));
    proc.once('close', (code) => fail(new Error(lastLine(errText) || `yt-dlp انتهى بالرمز ${code}`)));
    proc.stdout.once('data', (chunk) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      proc.stdout.pause();
      proc.stdout.unshift(chunk);
      resolve({ proc, stream: proc.stdout });
    });
  });
}

// نبدأ بالعملاء الأكثر ثباتاً في Termux ثم نحتفظ بالناجح
const YT_CLIENTS = ['android_vr', 'tv', 'mweb', 'web_safari', 'ios', 'default'];
let preferredClient = null;

/** يشغّل yt-dlp ويُرجع تيار الصوت بعد وصول أول بيانات (أو يفشل برسالة واضحة) */
async function startYtdlpStream(url) {
  const order = preferredClient ? [preferredClient, ...YT_CLIENTS.filter((c) => c !== preferredClient)] : YT_CLIENTS;
  let lastErr = new Error('تعذّر جلب الصوت');
  for (const clientName of order) {
    try {
      const result = await tryYtdlpStream(url, clientName);
      if (preferredClient !== clientName) {
        preferredClient = clientName;
        console.log(`yt-dlp: العميل الناجح = ${clientName}`);
      }
      return result;
    } catch (e) {
      lastErr = e;
      console.warn(`yt-dlp (${clientName}) فشل: ${e.message}`);
      if (
        /غير مثبّت|DRM protected|Video unavailable|Private video|members-only|confirm your age|copyright|not available in your country/i.test(
          e.message,
        )
      ) {
        break;
      }
    }
  }
  throw lastErr;
}

function killProc(state) {
  if (state.proc) {
    try {
      state.proc.kill('SIGKILL');
    } catch {}
    state.proc = null;
  }
}

// ───────────────────────── تحويل الطلب إلى أغانٍ ─────────────────────────
async function resolveTracks(input, requestedBy) {
  const query = String(input || '').trim();

  if (isUrl(query)) {
    if (isPlaylistUrl(query)) {
      let j;
      try {
        j = await ytdlpJson([
          '--flat-playlist',
          '--dump-single-json',
          '--yes-playlist',
          '--playlist-end',
          String(MAX_PLAYLIST_ITEMS),
          '--',
          query,
        ]);
      } catch (e) {
        console.error('playlist error:', e.message);
        throw new UserError('تعذّر قراءة قائمة التشغيل، تأكد أنها عامة وأن الرابط صحيح.');
      }
      const entries = (j.entries || [])
        .map((x) => trackFromInfo(x, requestedBy))
        .filter((t) => t.url)
        .slice(0, MAX_PLAYLIST_ITEMS);
      if (!entries.length) throw new UserError('قائمة التشغيل هذه فارغة أو خاصة، لا أستطيع الوصول إلى أغانيها.');
      return {
        tracks: entries,
        playlistTitle: j.title || 'قائمة تشغيل',
      };
    }

    try {
      const j = await ytdlpJson(['--flat-playlist', '--dump-single-json', '--no-playlist', '--', query]);
      const track = trackFromInfo(j, requestedBy);
      if (!track.url) throw new Error('missing url');
      return { tracks: [track] };
    } catch (e) {
      console.error('info error:', e.message);
      throw new UserError('تعذّر قراءة هذا الرابط. تأكد أنه صحيح وأن الفيديو غير خاص أو محجوب.');
    }
  }

  // بحث نصي مباشر عبر yt-dlp بدون play-dl
  let j;
  try {
    j = await ytdlpJson(['--flat-playlist', '--dump-single-json', '--', `ytsearch1:${query}`]);
  } catch (e) {
    console.error('yt-dlp search error:', e.message);
    throw new UserError('تعذّر البحث الآن، جرّب رابطاً مباشراً أو أعد المحاولة بعد قليل.');
  }

  const first = (j.entries || []).map((x) => trackFromInfo(x, requestedBy)).find((t) => t.url);
  if (!first) {
    const words = query.split(/\s+/).filter(Boolean);
    const s1 = words.length > 2 ? words.slice(0, 2).join(' ') : `${query} official audio`;
    const s2 = `${query} كاملة`;
    throw new UserError(
      `ما وجدت نتائج لـ **${cut(query, 80)}** 😅\nجرّب كلمات بحث مثل:\n• \`/شغل ${cut(s1, 60)}\`\n• \`/شغل ${cut(s2, 60)}\`\nأو اكتب اسم الفنان مع اسم الأغنية.`,
    );
  }

  return { tracks: [first] };
}

// ───────────────────────── إدارة الاتصال والتشغيل ─────────────────────────
function destroyState(state) {
  if (states.get(state.guildId) === state) states.delete(state.guildId);
  clearTimeout(state.idleTimer);
  state.queue = [];
  state.current = null;
  killProc(state);
  try {
    state.player.stop(true);
  } catch {}
  try {
    if (state.connection.state.status !== VoiceConnectionStatus.Destroyed) state.connection.destroy();
  } catch {}
}

async function createState(guild, voiceChannel, textChannel) {
  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: true,
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
  } catch {
    try {
      connection.destroy();
    } catch {}
    throw new UserError('تعذّر الاتصال بالقناة الصوتية، حاول مرة أخرى بعد قليل.');
  }

  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
  connection.subscribe(player);

  const state = {
    guildId: guild.id,
    channelId: voiceChannel.id,
    textChannel,
    connection,
    player,
    queue: [],
    current: null,
    resource: null,
    proc: null,
    loop: 'off', // off | song | queue
    skipFlag: false,
    volume: 1,
    idleTimer: null,
  };

  player.on(AudioPlayerStatus.Idle, () => {
    if (states.get(guild.id) === state) playNext(state).catch((e) => console.error('playNext:', e));
  });

  player.on('error', (err) => {
    console.error('Audio player error:', err.message);
    state.textChannel
      ?.send(`⚠️ حصلت مشكلة أثناء تشغيل **${cut(state.current?.title || 'الأغنية', 80)}**، سأنتقل للتالية.`)
      .catch(() => {});
  });

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      destroyState(state);
    }
  });

  states.set(guild.id, state);
  return state;
}

async function playNext(state) {
  clearTimeout(state.idleTimer);

  let next;
  const repeatSong = state.loop === 'song' && !state.skipFlag && state.current;
  state.skipFlag = false;

  if (repeatSong) {
    next = state.current;
  } else {
    if (state.loop === 'queue' && state.current) state.queue.push(state.current);
    next = state.queue.shift();
  }

  if (!next) {
    state.current = null;
    state.resource = null;
    state.idleTimer = setTimeout(() => destroyState(state), IDLE_LEAVE_MS);
    return;
  }

  state.current = next;
  killProc(state);
  try {
    const { proc, stream } = await startYtdlpStream(next.url);

    if (states.get(state.guildId) !== state) {
      try {
        proc.kill('SIGKILL');
      } catch {}
      return;
    }

    state.proc = proc;
    const resource = createAudioResource(stream, {
      inputType: StreamType.Arbitrary,
      inlineVolume: true,
    });
    resource.volume.setVolume(state.volume);
    state.resource = resource;
    state.player.play(resource);

    state.textChannel
      ?.send({
        content: `🎵 يعمل الآن: **${cut(next.title, 150)}** — *${cut(next.artist, 60)}* 🎧\nطلبها: ${next.requestedBy}`,
        components: buildControlRows(),
      })
      .catch(() => {});
  } catch (err) {
    console.error('stream error:', err.message);
    state.textChannel
      ?.send(
        `⚠️ تعذّر تشغيل **${cut(next.title, 100)}** وسأنتقل للأغنية التالية.\nالسبب: \`${cut(err.message, 150).replace(/`/g, "'")}\``,
      )
      .catch(() => {});
    state.current = null;
    state.resource = null;
    if (state.loop === 'song') state.loop = 'off';
    return playNext(state);
  }
}

// ───────────────────────── تعريف الأوامر ─────────────────────────
const COMMANDS = {};
function def(names, opts, run) {
  for (const n of [].concat(names)) COMMANDS[n.toLowerCase()] = { ...opts, run };
}

def(['play', 'شغل', 'تشغيل'], { guild: true }, async (msg, args) => {
  if (!args) return say(msg, 'اكتب اسم الأغنية أو الرابط بعد الأمر، مثال:\n`/شغل اسم الأغنية` أو `.شغل اسم الأغنية`');

  const vc = msg.member?.voice?.channel;
  if (!vc) return say(msg, 'ادخل إلى قناة صوتية أولاً ثم أعد كتابة الأمر 🎧');

  const perms = vc.permissionsFor(msg.guild.members.me);
  if (!perms?.has([PermissionsBitField.Flags.Connect, PermissionsBitField.Flags.Speak])) {
    return say(msg, 'لا أملك صلاحية **الاتصال** أو **التحدث** في هذه القناة الصوتية. أعطني الصلاحيتين وحاول مرة أخرى.');
  }

  let state = states.get(msg.guild.id);
  if (state && state.channelId !== vc.id) {
    return say(msg, `أنا أعمل حالياً في <#${state.channelId}>، انضم إليها لتطلب أغنية 🎧`);
  }

  if (typeof msg.channel?.sendTyping === 'function') {
    await msg.channel.sendTyping().catch(() => {});
  }

  let result;
  try {
    result = await resolveTracks(args, msg.member?.displayName || msg.author.username);
  } catch (e) {
    if (e instanceof UserError) return say(msg, e.message);
    console.error('resolve error:', e.message);
    return say(msg, 'تعذّر جلب الأغنية الآن، قد تكون الخدمة بطيئة أو الرابط غير متاح. حاول مرة أخرى بعد قليل.');
  }

  if (!state) {
    try {
      state = await createState(msg.guild, vc, msg.channel);
    } catch (e) {
      if (e instanceof UserError) return say(msg, e.message);
      throw e;
    }
  }
  state.textChannel = msg.channel;

  const room = MAX_QUEUE - state.queue.length;
  if (room <= 0) return say(msg, `قائمة الانتظار ممتلئة (الحد الأقصى ${MAX_QUEUE} أغنية).`);
  const tracks = result.tracks.slice(0, room);
  const wasIdle = !state.current;
  state.queue.push(...tracks);

  if (result.playlistTitle) {
    await say(msg, `📥 تمت إضافة **${tracks.length}** أغنية من قائمة **${cut(result.playlistTitle, 80)}** إلى الطابور.`);
  } else if (!wasIdle) {
    await say(
      msg,
      `📥 تمت إضافة **${cut(tracks[0].title, 120)}** إلى الطابور — مكانها رقم **${state.queue.length}** في الانتظار.`,
    );
  }

  if (wasIdle) await playNext(state);
});

def(['pause', 'مؤقت', 'ايقاف_مؤقت'], { guild: true, player: true, control: true }, async (msg, _a, state) => {
  if (!state.current) return say(msg, 'لا توجد أغنية تعمل الآن.');
  if (state.player.state.status === AudioPlayerStatus.Paused) {
    return say(msg, 'الموسيقى متوقفة مؤقتاً بالفعل. اكتب `/كمل` أو `.كمل` للمتابعة.');
  }
  state.player.pause();
  return say(msg, '⏸️ تم إيقاف الموسيقى مؤقتاً.');
});

def(['resume', 'كمل', 'استئناف'], { guild: true, player: true, control: true }, async (msg, _a, state) => {
  if (state.player.state.status !== AudioPlayerStatus.Paused) {
    return say(msg, 'الموسيقى تعمل بالفعل ولا تحتاج استئنافاً 🎶');
  }
  state.player.unpause();
  return say(msg, '▶️ تم استئناف التشغيل.');
});

def(['stop', 'وقف', 'ايقاف', 'اطلع'], { guild: true, player: true, control: true }, async (msg, _a, state) => {
  destroyState(state);
  return say(msg, '⏹️ تم إيقاف التشغيل وخرجت من القناة الصوتية. إلى اللقاء 👋');
});

def(['queue', 'قائمة', 'القائمة', 'طابور'], { guild: true, player: true }, async (msg, _a, state) => {
  const embed = new EmbedBuilder().setColor(COLOR).setTitle('📜 قائمة التشغيل');
  if (state.current) {
    embed.addFields({
      name: '🎵 يعمل الآن',
      value: `**${cut(state.current.title, 100)}** — *${cut(state.current.artist, 50)}* \`${fmt(state.current.duration)}\``,
    });
  }
  if (!state.queue.length) {
    embed.setDescription('لا توجد أغانٍ قادمة في الطابور. أضف المزيد بـ `/شغل` أو `.شغل`');
  } else {
    const lines = state.queue
      .slice(0, 10)
      .map((t, i) => `**${i + 1}.** ${cut(t.title, 70)} — *${cut(t.artist, 40)}* \`${fmt(t.duration)}\``);
    if (state.queue.length > 10) lines.push(`… و **${state.queue.length - 10}** أغنية أخرى`);
    embed.addFields({ name: '⏭️ القادم', value: lines.join('\n') });
  }
  embed.setFooter({ text: `التكرار: ${loopLabel(state.loop)}` });
  return sayEmbed(msg, embed);
});

def(['remove', 'حذف', 'ازالة'], { guild: true, player: true, control: true }, async (msg, args, state) => {
  const n = Number.parseInt(args, 10);
  if (!Number.isInteger(n)) return say(msg, 'اكتب رقم الأغنية التي تريد حذفها، مثال: `/حذف 2` أو `.حذف 2`');
  if (n < 1 || n > state.queue.length) {
    return say(
      msg,
      state.queue.length
        ? `الرقم يجب أن يكون بين 1 و ${state.queue.length}. اكتب \`/قائمة\` أو \`.قائمة\` لرؤية الأرقام.`
        : 'الطابور فارغ، لا يوجد ما يُحذف.',
    );
  }
  const [removed] = state.queue.splice(n - 1, 1);
  return say(msg, `🗑️ تم حذف **${cut(removed.title, 100)}** من الطابور.`);
});

def(['clear', 'مسح', 'تفريغ'], { guild: true, player: true, control: true }, async (msg, _a, state) => {
  const n = state.queue.length;
  state.queue = [];
  return say(msg, n ? `🧹 تم مسح **${n}** أغنية من الطابور. الأغنية الحالية ستكمل التشغيل.` : 'الطابور فارغ أصلاً.');
});

def(['skip', 'next', 'تخطي', 'التالي'], { guild: true, player: true, control: true }, async (msg, _a, state) => {
  if (!state.current) return say(msg, 'لا توجد أغنية تعمل الآن لأتخطاها.');
  const title = state.current.title;
  state.skipFlag = true;
  state.player.stop(true);
  await say(msg, `⏭️ تم تخطي **${cut(title, 100)}**.`);
});

def(['volume', 'صوت', 'الصوت'], { guild: true, player: true, control: true }, async (msg, args, state) => {
  if (!args) return say(msg, `🔊 مستوى الصوت الحالي: **${Math.round(state.volume * 100)}%**\nلتغييره: \`/صوت 0-100\` أو \`.صوت 0-100\``);
  const v = Number(args);
  if (!Number.isFinite(v) || v < 0 || v > 100) return say(msg, 'اكتب رقماً بين 0 و 100، مثال: `/صوت 60` أو `.صوت 60`');
  state.volume = v / 100;
  state.resource?.volume?.setVolume(state.volume);
  return say(msg, `🔊 تم ضبط الصوت على **${Math.round(v)}%**.`);
});

def(['loop', 'تكرار'], { guild: true, player: true, control: true }, async (msg, args, state) => {
  const a = String(args || '').trim().toLowerCase();
  if (['queue', 'q', 'القائمة', 'قائمة'].includes(a)) state.loop = state.loop === 'queue' ? 'off' : 'queue';
  else if (['song', 's', 'track', 'الأغنية', 'اغنية', 'أغنية'].includes(a)) state.loop = state.loop === 'song' ? 'off' : 'song';
  else if (['off', 'ايقاف', 'إيقاف'].includes(a)) state.loop = 'off';
  else if (!a) state.loop = state.loop === 'off' ? 'song' : 'off';
  else {
    return say(
      msg,
      'الاستخدام:\n• `/تكرار` تشغيل/إيقاف تكرار الأغنية الحالية\n• `/تكرار قائمة` تكرار القائمة كاملة\n• `/تكرار ايقاف` إيقاف التكرار',
    );
  }

  const text = {
    off: '➡️ تم إيقاف التكرار.',
    song: '🔂 تم تفعيل تكرار الأغنية الحالية.',
    queue: '🔁 تم تفعيل تكرار القائمة كاملة.',
  }[state.loop];
  return say(msg, text);
});

def(['shuffle', 'خلط'], { guild: true, player: true, control: true }, async (msg, _a, state) => {
  if (state.queue.length < 2) return say(msg, 'أحتاج أغنيتين على الأقل في الطابور لأخلطه.');
  for (let i = state.queue.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [state.queue[i], state.queue[j]] = [state.queue[j], state.queue[i]];
  }
  return say(msg, '🔀 تم خلط ترتيب الطابور. اكتب `/قائمة` أو `.قائمة` لرؤية الترتيب الجديد.');
});

def(['nowplaying', 'np', 'الحالية', 'الان', 'الآن'], { guild: true, player: true }, async (msg, _a, state) => {
  const t = state.current;
  if (!t) return say(msg, 'لا توجد أغنية تعمل الآن.');
  const played = Math.floor((state.resource?.playbackDuration || 0) / 1000);
  const remaining = t.duration ? Math.max(t.duration - played, 0) : 0;
  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle(`🎵 ${cut(t.title, 200)}`)
    .setURL(t.url)
    .addFields(
      { name: 'الفنان / القناة', value: cut(t.artist, 100), inline: true },
      { name: 'المدة', value: t.duration ? `${fmt(played)} / ${fmt(t.duration)}` : 'بث مباشر', inline: true },
      { name: 'المتبقي', value: t.duration ? fmt(remaining) : '—', inline: true },
      { name: 'طلبها', value: cut(t.requestedBy, 60), inline: true },
      { name: 'التكرار', value: loopLabel(state.loop), inline: true },
      { name: 'الصوت', value: `${Math.round(state.volume * 100)}%`, inline: true },
    );
  if (t.thumbnail) embed.setThumbnail(t.thumbnail);
  return sayEmbed(msg, embed);
});

def(['source', 'رابط', 'المصدر'], { guild: true, player: true }, async (msg, _a, state) => {
  if (!state.current) return say(msg, 'لا توجد أغنية تعمل الآن.');
  return say(msg, `🔗 المصدر (${state.current.source}): ${state.current.url}`);
});

def(['help', 'مساعدة', 'اوامر', 'أوامر'], {}, async (msg) => {
  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle(`🎧 ${BOT_NAME} — الأوامر`)
    .setDescription('يمكنك استخدام أوامر `/` أو النقطة `.` بالعربية (أو الإنجليزية).')
    .addFields(
      {
        name: 'التشغيل',
        value: '`/شغل <اسم/رابط>` تشغيل أغنية\n`/مؤقت` إيقاف مؤقت\n`/كمل` استئناف\n`/وقف` إيقاف وخروج',
      },
      {
        name: 'القائمة',
        value: '`/قائمة` عرض القائمة\n`/حذف <رقم>` حذف أغنية\n`/مسح` مسح القائمة\n`/خلط` خلط القائمة',
      },
      {
        name: 'التحكم',
        value: '`/التالي` تخطي\n`/صوت <0-100>` الصوت\n`/تكرار` تكرار الأغنية (`/تكرار قائمة` للقائمة)',
      },
      {
        name: 'معلومات',
        value: '`/الحالية` الأغنية الحالية\n`/المصدر` رابط المصدر\n`/مساعدة` هذه القائمة',
      },
    );
  return sayEmbed(msg, embed);
});

// ───────────────────────── تسجيل أوامر Slash (/) ─────────────────────────
const SLASH_COMMANDS = [
  new SlashCommandBuilder().setName('مساعدة').setDescription('عرض قائمة الأوامر'),
  new SlashCommandBuilder()
    .setName('شغل')
    .setDescription('تشغيل أو إضافة أغنية')
    .addStringOption((o) => o.setName('query').setDescription('اسم الأغنية أو الرابط').setRequired(true)),
  new SlashCommandBuilder().setName('مؤقت').setDescription('إيقاف مؤقت'),
  new SlashCommandBuilder().setName('كمل').setDescription('استئناف التشغيل'),
  new SlashCommandBuilder().setName('وقف').setDescription('إيقاف والخروج من القناة الصوتية'),
  new SlashCommandBuilder().setName('التالي').setDescription('تخطي الأغنية الحالية'),
  new SlashCommandBuilder().setName('قائمة').setDescription('عرض قائمة التشغيل'),
  new SlashCommandBuilder()
    .setName('حذف')
    .setDescription('حذف أغنية من الطابور')
    .addIntegerOption((o) => o.setName('index').setDescription('رقم الأغنية').setRequired(true)),
  new SlashCommandBuilder().setName('مسح').setDescription('مسح قائمة الانتظار'),
  new SlashCommandBuilder().setName('خلط').setDescription('خلط ترتيب الطابور'),
  new SlashCommandBuilder()
    .setName('صوت')
    .setDescription('ضبط مستوى الصوت')
    .addIntegerOption((o) => o.setName('level').setDescription('من 0 إلى 100').setRequired(true)),
  new SlashCommandBuilder()
    .setName('تكرار')
    .setDescription('وضع التكرار')
    .addStringOption((o) =>
      o
        .setName('mode')
        .setDescription('اغنية أو قائمة أو ايقاف')
        .addChoices(
          { name: 'اغنية', value: 'song' },
          { name: 'قائمة', value: 'queue' },
          { name: 'ايقاف', value: 'off' },
        ),
    ),
  new SlashCommandBuilder().setName('الحالية').setDescription('عرض الأغنية الحالية'),
  new SlashCommandBuilder().setName('المصدر').setDescription('عرض رابط المصدر'),
].map((c) => c.toJSON());

async function registerSlashCommands(clientId) {
  const rest = new REST({ version: '10' }).setToken(TOKEN);
  await rest.put(Routes.applicationCommands(clientId), { body: SLASH_COMMANDS });
}

// ───────────────────────── استقبال الرسائل ─────────────────────────
client.on('messageCreate', async (msg) => {
  if (msg.author.bot) return;

  const m = msg.content.trim().match(/^([.!/])([\p{L}_-]+)(?:\s+([\s\S]*))?$/u);
  if (!m) return;

  const [, usedPrefix, rawName, rest = ''] = m;
  const name = rawName.toLowerCase();
  const cmd = COMMANDS[name];

  if (usedPrefix !== PREFIX) {
    if (cmd) await say(msg, `الأوامر عندي تبدأ بنقطة فقط، جرّب: \`${PREFIX}${name}\``).catch(() => {});
    return;
  }

  try {
    if (!cmd) {
      return await say(msg, `الأمر \`${PREFIX}${name}\` غير موجود. اكتب \`.مساعدة\` لعرض الأوامر المتاحة.`);
    }

    if (cmd.guild && !msg.guild) {
      return await say(msg, 'هذا الأمر يعمل داخل السيرفر فقط، لأن الموسيقى تُشغَّل في القنوات الصوتية 🎧');
    }

    const state = msg.guild ? states.get(msg.guild.id) : null;
    if (cmd.player && !state) {
      return await say(msg, 'لا توجد موسيقى تعمل الآن. ابدأ بـ `.شغل <اسم الأغنية>` 🎶');
    }

    if (state) state.textChannel = msg.channel;

    if (cmd.control) {
      const vc = msg.member?.voice?.channel;
      if (!vc || vc.id !== state.channelId) {
        return await say(msg, `ادخل إلى <#${state.channelId}> أولاً لتتحكم بالموسيقى 🎧`);
      }
    }

    await cmd.run(msg, rest.trim(), state);
  } catch (e) {
    console.error(`خطأ في الأمر ${name}:`, e);
    await say(msg, 'حصل خطأ غير متوقع، حاول مرة أخرى بعد قليل.').catch(() => {});
  }
});

// ───────────────────────── استقبال أوامر Slash (/) ─────────────────────────
// ───────────────────────── لوحة التحكم (أزرار) ─────────────────────────
function buildControlRows() {
  const btn = (id, label, style) => new ButtonBuilder().setCustomId(`ctl:${id}`).setLabel(label).setStyle(style);
  return [
    new ActionRowBuilder().addComponents(
      btn('toggle', '⏯ تشغيل / إيقاف', ButtonStyle.Primary),
      btn('skip', '⏭ تخطي', ButtonStyle.Secondary),
      btn('stop', '⏹ إيقاف', ButtonStyle.Danger),
    ),
    new ActionRowBuilder().addComponents(
      btn('loop', '🔁 تكرار', ButtonStyle.Secondary),
      btn('shuffle', '🔀 خلط', ButtonStyle.Secondary),
      btn('queue', '📜 القائمة', ButtonStyle.Secondary),
    ),
  ];
}

async function handleControlButton(interaction) {
  const action = interaction.customId.slice(4);
  const reply = (content) => interaction.reply({ content, ephemeral: true }).catch(() => {});

  const state = interaction.guild ? states.get(interaction.guild.id) : null;
  if (!state || !state.current) return reply('لا توجد موسيقى تعمل الآن.');

  const vc = interaction.member?.voice?.channel;
  if (!vc || vc.id !== state.channelId) return reply(`ادخل إلى <#${state.channelId}> أولاً لتتحكم بالموسيقى 🎧`);

  switch (action) {
    case 'toggle': {
      if (state.player.state.status === AudioPlayerStatus.Paused) {
        state.player.unpause();
        return reply('▶️ تم استئناف التشغيل.');
      }
      state.player.pause();
      return reply('⏸️ تم إيقاف الموسيقى مؤقتاً.');
    }
    case 'skip': {
      const title = state.current.title;
      state.skipFlag = true;
      state.player.stop(true);
      return reply(`⏭️ تم تخطي **${cut(title, 100)}**.`);
    }
    case 'stop': {
      destroyState(state);
      return reply('⏹️ تم الإيقاف والخروج من القناة الصوتية. 👋');
    }
    case 'loop': {
      state.loop = state.loop === 'off' ? 'song' : state.loop === 'song' ? 'queue' : 'off';
      const label = { off: 'متوقف ➡️', song: 'تكرار الأغنية 🔂', queue: 'تكرار القائمة 🔁' }[state.loop];
      return reply(`التكرار: **${label}**`);
    }
    case 'shuffle': {
      if (state.queue.length < 2) return reply('أحتاج أغنيتين على الأقل في الطابور لأخلطه.');
      for (let i = state.queue.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [state.queue[i], state.queue[j]] = [state.queue[j], state.queue[i]];
      }
      return reply('🔀 تم خلط ترتيب الطابور.');
    }
    case 'queue': {
      if (!state.queue.length) return reply('لا توجد أغانٍ قادمة في الطابور.');
      const lines = state.queue
        .slice(0, 10)
        .map((t, i) => `**${i + 1}.** ${cut(t.title, 70)} — *${cut(t.artist, 40)}*`);
      if (state.queue.length > 10) lines.push(`… و **${state.queue.length - 10}** أغنية أخرى`);
      return reply(`📜 **القادم:**\n${lines.join('\n')}`);
    }
    default:
      return reply('هذا الزر غير معروف.');
  }
}

client.on('interactionCreate', async (interaction) => {
  if (interaction.isButton() && interaction.customId.startsWith('ctl:')) {
    return handleControlButton(interaction).catch((e) => console.error('control button:', e));
  }
  if (!interaction.isChatInputCommand()) return;

  const name = interaction.commandName;
  const cmd = COMMANDS[name];
  if (!cmd) {
    return interaction.reply({ content: 'الأمر غير موجود.', ephemeral: true }).catch(() => {});
  }

  let restText = '';
  if (name === 'play' || name === 'شغل') restText = interaction.options.getString('query', true);
  else if (name === 'remove' || name === 'حذف') restText = String(interaction.options.getInteger('index', true));
  else if (name === 'volume' || name === 'صوت') restText = String(interaction.options.getInteger('level', true));
  else if (name === 'loop' || name === 'تكرار') restText = interaction.options.getString('mode') || '';

  if (cmd.guild && !interaction.guild) {
    return interaction
      .reply({ content: 'هذا الأمر يعمل داخل السيرفر فقط، لأن الموسيقى تُشغَّل في القنوات الصوتية 🎧', ephemeral: true })
      .catch(() => {});
  }

  const state = interaction.guild ? states.get(interaction.guild.id) : null;
  if (cmd.player && !state) {
    return interaction.reply({ content: 'لا توجد موسيقى تعمل الآن. ابدأ بـ `/شغل <اسم الأغنية>` 🎶' }).catch(() => {});
  }

  if (cmd.control) {
    const vc = interaction.member?.voice?.channel;
    if (!vc || vc.id !== state.channelId) {
      return interaction.reply({ content: `ادخل إلى <#${state.channelId}> أولاً لتتحكم بالموسيقى 🎧` }).catch(() => {});
    }
  }

  await interaction.deferReply().catch(() => {});
  let firstResponseSent = false;

  const adapterMsg = {
    guild: interaction.guild,
    channel: interaction.channel,
    member: interaction.member,
    author: interaction.user,
    content: `${PREFIX}${name} ${restText}`.trim(),
    reply: async (payload) => {
      const data = typeof payload === 'string' ? { content: payload } : { ...payload };
      delete data.allowedMentions;
      if (!firstResponseSent) {
        firstResponseSent = true;
        return interaction.editReply(data);
      }
      return interaction.followUp(data);
    },
  };

  if (state) state.textChannel = interaction.channel;

  try {
    await cmd.run(adapterMsg, restText.trim(), state);
    if (!firstResponseSent) {
      await interaction.editReply({ content: '✅ تم التنفيذ.' }).catch(() => {});
    }
  } catch (e) {
    console.error(`خطأ في الأمر /${name}:`, e);
    if (!firstResponseSent) {
      await interaction.editReply({ content: 'حصل خطأ غير متوقع، حاول مرة أخرى بعد قليل.' }).catch(() => {});
    }
  }
});

// ───────────────────────── التشغيل ─────────────────────────
client.once('clientReady', async () => {
  console.log(`✅ ${client.user.tag} يعمل الآن في ${client.guilds.cache.size} سيرفر.`);
  client.user.setActivity('🎵 /مساعدة', { type: 2 });

  // تحديث yt-dlp تلقائياً عند التشغيل ثم كل 12 ساعة، لأن YouTube يغيّر حمايته باستمرار
  const updateYtdlp = () => {
    const isTermux = (process.env.PREFIX || '').includes('com.termux');
    const [bin, args] = isTermux
      ? ['sh', ['-c', 'pkg install -y python-yt-dlp']]
      : [YTDLP, ['-U']];
    execFile(bin, args, { timeout: 180_000 }, (err, stdout) => {
      if (err) return console.warn('تعذّر تحديث yt-dlp الآن:', lastLine(err.message));
      console.log('✅ فحص تحديث yt-dlp:', lastLine(stdout) || 'تم');
    });
  };
  updateYtdlp();
  setInterval(updateYtdlp, 12 * 60 * 60 * 1000).unref();
  try {
    await registerSlashCommands(client.user.id);
    console.log('✅ تم تسجيل أوامر / بنجاح.');
  } catch (e) {
    console.error('❌ فشل تسجيل أوامر /:', e);
  }
});

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('SIGINT', () => {
  for (const s of states.values()) destroyState(s);
  client.destroy();
  process.exit(0);
});

client.login(TOKEN).catch((e) => {
  console.error('❌ فشل تسجيل الدخول. تأكد أن التوكن صحيح وأن Message Content Intent مفعّل:', e.message);
  process.exit(1);
});
