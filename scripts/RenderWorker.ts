#!/usr/bin/env tsx
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import http from 'http';
import https from 'https';
import { spawn, execSync, spawnSync } from 'child_process';
import { uploadToR2, CDN_BASE_DOMAIN } from '../src/functions/r2-client';

// Material download helper function
async function downloadFile(url: string, destPath: string, minSizeBytes = 1000): Promise<boolean> {
  try {
    const parentDir = path.dirname(destPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    // Reuse if local file already exists and meets minimum size requirements
    if (fs.existsSync(destPath)) {
      const stats = fs.statSync(destPath);
      if (stats.size >= minSizeBytes) {
        return true;
      }
    }

    // Attempt up to 2 downloads with a 20-second timeout
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) {
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 1000));
            continue;
          }
          return false;
        }
        const arrayBuffer = await res.arrayBuffer();
        if (arrayBuffer.byteLength < minSizeBytes) return false;

        fs.writeFileSync(destPath, new Uint8Array(arrayBuffer));
        return true;
      } catch (_) {
        if (attempt >= 2) return false;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    return false;
  } catch (err: any) {
    return false;
  }
}

// Probe exact audio duration using ffprobe
function getMediaExactDuration(filePath: string): number | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const args = [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath,
    ];
    const ret = spawnSync('ffprobe', args, { encoding: 'utf-8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (ret.status === 0 && ret.stdout) {
      const val = parseFloat(ret.stdout.trim());
      if (!isNaN(val) && val > 0) {
        return Number(val.toFixed(3));
      }
    }
  } catch (e) {}
  return null;
}

// Apply slight pitch shift to MP4 audio track
// 核心原理：微调音频基频（Hz），实现声学水印与听感无损去重
// 策略顺序：优先 ffmpeg rubberband 滤镜（音质最佳），失败则降级为 asetrate+atempo 滤镜
// pitchCents: 音调微调音分（cents），1 半音 = 100 音分 ≈ 5.95% 频率变化
async function applyAudioPitchShift(mp4Path: string, pitchCents: number): Promise<boolean> {
  if (!pitchCents || pitchCents === 0) return true;
  if (!fs.existsSync(mp4Path)) return false;

  const tmpPath = mp4Path.replace(/\.mp4$/, `_pitchshift_tmp.mp4`);

  // pitch ratio = 2^(cents/1200)
  const pitchRatio = Math.pow(2, pitchCents / 1200);
  const baseSampleRate = 48000;
  const shiftedSampleRate = Math.round(baseSampleRate * pitchRatio);

  const strategies: Array<{ name: string; audioFilter: string }> = [
    {
      name: 'rubberband',
      audioFilter: `rubberband=pitch=${pitchRatio.toFixed(6)}`,
    },
    {
      name: 'asetrate+atempo',
      audioFilter: `asetrate=${shiftedSampleRate},aresample=${baseSampleRate},atempo=${(1 / pitchRatio).toFixed(6)}`,
    },
  ];

  for (const strategy of strategies) {
    try {
      const args = [
        '-y',
        '-i', mp4Path,
        '-vcodec', 'copy',
        '-af', strategy.audioFilter,
        '-acodec', 'aac',
        '-b:a', '192k',
        tmpPath,
      ];

      const ret = spawnSync('ffmpeg', args, { timeout: 120000, stdio: 'pipe' });

      if (ret.status === 0 && fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 10000) {
        fs.renameSync(tmpPath, mp4Path);
        return true;
      }
    } catch (_e) {
      if (fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch (_) {}
      }
    }
  }

  return false;
}

// Load multi-tier environment variables
// 1. 开发模式：支持 .env 与 .env.desktop
// 2. 打包模式：严格禁止 .env，仅允许读取 .env.desktop
function loadEnv() {
  const procResourcesPath = (process as any).resourcesPath || '';
  const isPackaged = Boolean(
    procResourcesPath ||
    __dirname.includes('.asar') ||
    (process.env.ELECTRON_RUN_AS_NODE === '1' && !fs.existsSync(path.resolve(__dirname, '../../package.json')))
  );

  const candidatePaths = isPackaged
    ? [
        path.join(procResourcesPath, '.env.desktop'),
        path.join(procResourcesPath, 'app.asar.unpacked', '.env.desktop'),
        path.resolve(process.cwd(), '.env.desktop'),
        path.resolve(__dirname, '../.env.desktop'),
        path.resolve(__dirname, '../../.env.desktop'),
      ].filter(Boolean)
    : [
        path.resolve(process.cwd(), '.env.desktop'),
        path.resolve(__dirname, '../.env.desktop'),
        path.resolve(__dirname, '../../.env.desktop'),
        path.resolve(process.cwd(), '.env'),
        path.resolve(process.cwd(), '.env.local'),
        path.resolve(__dirname, '../.env'),
        path.resolve(__dirname, '../.env.local'),
      ].filter(Boolean);

  for (const envPath of candidatePaths) {
    if (fs.existsSync(envPath)) {
      try {
        const lines = fs.readFileSync(envPath, 'utf-8').split('\n');
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const idx = trimmed.indexOf('=');
          if (idx > 0) {
            const key = trimmed.slice(0, idx).trim();
            const val = trimmed.slice(idx + 1).trim().replace(/(^["'])|(["']$)/g, '');
            if (!process.env[key]) {
              process.env[key] = val;
            }
          }
        }
      } catch (e) {}
      break;
    }
  }
}
loadEnv();

// 提取命令行、环境变量或本地会话中的 Token
function extractAuthToken(): string {
  const args = process.argv.slice(2);
  for (const a of args) {
    if (a.startsWith('--token=')) {
      return a.slice(8).trim();
    }
  }
  if (process.env.SHORTVIDEO_AUTH_TOKEN && process.env.SHORTVIDEO_AUTH_TOKEN.trim()) {
    return process.env.SHORTVIDEO_AUTH_TOKEN.trim();
  }
  if (process.env.AUTH_TOKEN && process.env.AUTH_TOKEN.trim()) {
    return process.env.AUTH_TOKEN.trim();
  }

  // user_session.json
  try {
    const candidateDirs = [
      path.join(process.env.APPDATA || '', 'shortvideo'),
      path.join(process.env.APPDATA || '', 'ShortVideo'),
      path.join(process.env.HOME || '', '.config', 'shortvideo'),
      path.join(process.env.HOME || '', '.config', 'ShortVideo'),
      path.join(os.homedir(), 'AppData', 'Roaming', 'shortvideo'),
      path.join(os.homedir(), 'AppData', 'Roaming', 'ShortVideo'),
      path.resolve(__dirname, '..'),
    ];
    for (const d of candidateDirs) {
      if (!d) continue;
      const sFile = path.join(d, 'user_session.json');
      if (fs.existsSync(sFile)) {
        const raw = fs.readFileSync(sFile, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed?.token && typeof parsed.token === 'string') {
          return parsed.token.trim();
        }
      }
    }
  } catch (_) {}

  return '';
}

export function decryptStoredToken(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  // 1. 若本身即为标准 JWT Token (xxx.yyy.zzz)，直接返回
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmed)) {
    return trimmed;
  }
  // 2. 仅在环境变量显式配置了 AES 密钥时尝试解密 AES-256-CBC Token
  try {
    const keyHex = (process.env.NEXT_PUBLIC_AESKEY || '').trim();
    const ivHex = (process.env.NEXT_PUBLIC_AESIV || '').trim();
    if (!keyHex || !ivHex) {
      return '';
    }
    const key = Buffer.from(keyHex.padEnd(64, '0'), 'hex');
    const iv = Buffer.from(ivHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-cbc', key as any, iv as any);
    let decrypted = decipher.update(trimmed, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    if (decrypted) {
      try {
        const parsed = JSON.parse(decrypted);
        if (typeof parsed === 'string') return parsed.trim();
        if (parsed && typeof parsed.token === 'string') return parsed.token.trim();
      } catch {
        return decrypted.trim();
      }
    }
  } catch (_) {}
  return '';
}

const CURRENT_AUTH_TOKEN = decryptStoredToken(extractAuthToken());


const DEFAULT_API_BASE =
  process.env.SHORTVIDEO_API_BASE ||
  process.env.NEXT_PUBLIC_APP_SITE_URL ||
  process.env.NEXT_PUBLIC_SITE_ORIGIN ||
  '';
const getCdnDomain = () => (process.env.NEXT_PUBLIC_DOWNLOAD_BASE_URL || CDN_BASE_DOMAIN || '').trim().replace(/\/+$/, '');
const POLL_INTERVAL_MS = 30000; // 30
function resolveSafeRootDir(): string {
  if (process.env.SHORTVIDEO_ROOT_DIR && !process.env.SHORTVIDEO_ROOT_DIR.includes('.asar')) {
    return process.env.SHORTVIDEO_ROOT_DIR;
  }
  if (!__dirname.includes('.asar')) {
    return path.resolve(__dirname, '..');
  }
  // app.asar  ， ，  .asar   ENOTDIR
  const fallbackBase = process.env.APPDATA || process.env.HOME || os.homedir();
  return path.join(fallbackBase, 'ShortVideo');
}

const ROOT_DIR = resolveSafeRootDir();

/**
 *  ：
 * 1.   SHORTVIDEO_OUTPUT_DIR（ ，  %APPDATA%/shortvideo/out）
 * 2.   APPDATA/shortvideo/out  
 * 3.   out
 */
function resolveBaseOutputDir(): string {
  if (process.env.SHORTVIDEO_OUTPUT_DIR && !process.env.SHORTVIDEO_OUTPUT_DIR.includes('.asar')) {
    return process.env.SHORTVIDEO_OUTPUT_DIR;
  }
  if (__dirname.includes('.asar') || (process as any).resourcesPath) {
    const fallbackBase = process.env.APPDATA || process.env.HOME || os.homedir();
    return path.join(fallbackBase, 'shortvideo', 'out');
  }
  return path.join(ROOT_DIR, 'out');
}

// Cloudflare R2
const HAS_R2_CONFIG = Boolean(
  process.env.R2_ACCOUNT_ID &&
  process.env.R2_ACCESS_KEY_ID &&
  process.env.R2_SECRET_ACCESS_KEY
);

// CLI rendering script multi-language (14 languages) mechanism
export const SCRIPT_VALID_LANGS = ['zh', 'en', 'ja', 'ko', 'vi', 'th', 'id', 'es', 'fr', 'pt', 'de', 'it', 'ru', 'tr'] as const;
export type ScriptSupportedLang = typeof SCRIPT_VALID_LANGS[number];

export function normalizeScriptLang(lang?: string | null): ScriptSupportedLang {
  if (!lang) return 'zh';
  const clean = String(lang).toLowerCase().trim();
  if ((SCRIPT_VALID_LANGS as readonly string[]).includes(clean)) {
    return clean as ScriptSupportedLang;
  }
  const prefix = clean.split(/[-_]/)[0];
  if ((SCRIPT_VALID_LANGS as readonly string[]).includes(prefix)) {
    return prefix as ScriptSupportedLang;
  }
  return 'zh';
}

export function getActiveScriptLang(): ScriptSupportedLang {
  return normalizeScriptLang(process.env.SHORTVIDEO_LANG || process.env.LANG || 'zh');
}

const SCRIPT_I18N_RULES: Array<{ regex: RegExp; translations: Partial<Record<ScriptSupportedLang, string>> }> = [
  {
    regex: /⏳\s*渲染进度:\s*([\d.]+)%\s*\((\d+)\/(\d+)\s*帧\)\s*\|\s*剩余预计:\s*([^\r\n]+)/g,
    translations: {
      "zh": "⏳ 渲染进度: $1% ($2/$3 帧) | 剩余预计: $4",
      "en": "⏳ Render progress: $1% ($2/$3 frames) | ETA: $4",
      "ja": "⏳ レンダリング進捗: $1% ($2/$3 フレーム) | 残り時間: $4",
      "ko": "⏳ 렌더링 진행률: $1% ($2/$3 프레임) | 남은 예상 시간: $4",
      "vi": "⏳ Tiến độ kết xuất: $1% ($2/$3 khung hình) | Còn lại: $4",
      "th": "⏳ ความคืบหน้าการเรนเดอร์: $1% ($2/$3 เฟรม) | เวลาที่เหลือ: $4",
      "id": "⏳ Kemajuan render: $1% ($2/$3 bingkai) | Sisa waktu: $4",
      "es": "⏳ Progreso de renderizado: $1% ($2/$3 cuadros) | Tiempo restante: $4",
      "fr": "⏳ Progression du rendu : $1% ($2/$3 images) | Temps restant : $4",
      "pt": "⏳ Progresso da renderização: $1% ($2/$3 quadros) | Tempo restante: $4",
      "de": "⏳ Render-Fortschritt: $1% ($2/$3 Frames) | Verbleibend: $4",
      "it": "⏳ Avanzamento rendering: $1% ($2/$3 fotogrammi) | Rimanente: $4",
      "ru": "⏳ Прогресс рендеринга: $1% ($2/$3 кадров) | Осталось: $4",
      "tr": "⏳ İşleme ilerlemesi: %$1 ($2/$3 kare) | Kalan süre: $4",
    }
  },
  {
    regex: /⏳\s*渲染进度:\s*([\d.]+)%\s*\((\d+)\/(\d+)\s*帧\)/g,
    translations: {
      "zh": "⏳ 渲染进度: $1% ($2/$3 帧)",
      "en": "⏳ Render progress: $1% ($2/$3 frames)",
      "ja": "⏳ レンダリング進捗: $1% ($2/$3 フレーム)",
      "ko": "⏳ 렌더링 진행률: $1% ($2/$3 프레임)",
      "vi": "⏳ Tiến độ kết xuất: $1% ($2/$3 khung hình)",
      "th": "⏳ ความคืบหน้าการเรนเดอร์: $1% ($2/$3 เฟรม)",
      "id": "⏳ Kemajuan render: $1% ($2/$3 bingkai)",
      "es": "⏳ Progreso de renderizado: $1% ($2/$3 cuadros)",
      "fr": "⏳ Progression du rendu : $1% ($2/$3 images)",
      "pt": "⏳ Progresso da renderização: $1% ($2/$3 quadros)",
      "de": "⏳ Render-Fortschritt: $1% ($2/$3 Frames)",
      "it": "⏳ Avanzamento rendering: $1% ($2/$3 fotogrammi)",
      "ru": "⏳ Прогресс рендеринга: $1% ($2/$3 кадров)",
      "tr": "⏳ İşleme ilerlemesi: %$1 ($2/$3 kare)",
    }
  },
  {
    regex: /根据任务语言设定检测到 (\d+) 种渲染版本，即将开始渲染[:：]/g,
    translations: {
      "zh": "根据任务语言设定检测到 $1 种渲染版本，即将开始渲染:",
      "en": "Detected $1 render versions based on task language settings, starting render:",
      "ja": "タスク言語設定に基づき $1 種類のレンダリングバージョンを検出しました。開始します:",
      "ko": "작업 언어 설정에 따라 $1개 렌더링 버전이 감지되었습니다. 렌더링을 시작합니다:",
      "vi": "Đã phát hiện $1 phiên bản render dựa trên cài đặt ngôn ngữ, chuẩn bị bắt đầu render:",
      "th": "ตรวจพบ $1 เวอร์ชันเรนเดอร์ตามการตั้งค่าภาษา กำลังเริ่มเรนเดอร์:",
      "id": "Mendeteksi $1 versi render berdasarkan pengaturan bahasa, memulai render:",
      "es": "Se detectaron $1 versiones de renderizado según la configuración de idioma, iniciando:",
      "fr": "Détection de $1 versions de rendu basées sur la langue, démarrage du rendu :",
      "pt": "Detectadas $1 versões de renderização com base no idioma, iniciando:",
      "de": "$1 Rendering-Versionen basierend auf den Sprachoptionen erkannt, Rendering wird gestartet:",
      "it": "Rilevate $1 versioni di rendering in base alla lingua, avvio del rendering:",
      "ru": "Обнаружено $1 версий рендеринга на основе настроек языка, запуск рендеринга:",
      "tr": "Görev dil ayarlarına göre $1 işleme sürümü algılandı, işleme başlatılıyor:",
    }
  },
  {
    regex: /正在执行【(.*?)】渲染 \((.*?)\)\.\.\./g,
    translations: {
      "zh": "正在执行【$1】渲染 ($2)...",
      "en": "Executing [$1] rendering ($2)...",
      "ja": "【$1】のレンダリングを実行中 ($2)...",
      "ko": "【$1】 렌더링 실행 중 ($2)...",
      "vi": "Đang thực hiện render [$1] ($2)...",
      "th": "กำลังเรนเดอร์ [$1] ($2)...",
      "id": "Mengeksekusi rendering [$1] ($2)...",
      "es": "Ejecutando renderizado de [$1] ($2)...",
      "fr": "Exécution du rendu [$1] ($2)...",
      "pt": "Executando renderização de [$1] ($2)...",
      "de": "Rendering von [$1] wird ausgeführt ($2)...",
      "it": "Esecuzione rendering di [$1] ($2)...",
      "ru": "Выполнение рендеринга [$1] ($2)...",
      "tr": "[$1] işlemesi yürütülüyor ($2)...",
    }
  },
  {
    regex: /【(.*?)】渲染完成! 耗时[:：]\s*(.*?)s \| 文件大小[:：]\s*(.*?) MB/g,
    translations: {
      "zh": "【$1】渲染完成! 耗时: $2s | 文件大小: $3 MB",
      "en": "[$1] render completed! Time: $2s | File size: $3 MB",
      "ja": "【$1】レンダリング完了! 所要時間: $2s | ファイルサイズ: $3 MB",
      "ko": "【$1】 렌더링 완료! 소요 시간: $2s | 파일 크기: $3 MB",
      "vi": "[$1] render thành công! Thời gian: $2s | Dung lượng: $3 MB",
      "th": "[$1] เรนเดอร์เสร็จสมบูรณ์! ใช้เวลา: $2 วินาที | ขนาดไฟล์: $3 MB",
      "id": "[$1] render selesai! Waktu: $2s | Ukuran berkas: $3 MB",
      "es": "¡Renderizado de [$1] completado! Tiempo: $2s | Tamaño: $3 MB",
      "fr": "Rendu de [$1] terminé ! Temps : $2s | Taille : $3 MB",
      "pt": "Renderização de [$1] concluída! Tempo: $2s | Tamanho: $3 MB",
      "de": "Rendering von [$1] abgeschlossen! Dauer: $2s | Dateigröße: $3 MB",
      "it": "Rendering di [$1] completato! Tempo: $2s | Dimensione file: $3 MB",
      "ru": "Рендеринг [$1] завершен! Время: $2с | Размер файла: $3 МБ",
      "tr": "[$1] işlemesi tamamlandı! Süre: $2s | Dosya boyutu: $3 MB",
    }
  },
  {
    regex: /正在对音频轨做微小变调 \((.*?) 音分\)，人耳无感知但声学指纹差异化\.\.\./g,
    translations: {
      "zh": "正在对音频轨做微小变调 ($1 音分)，人耳无感知但声学指纹差异化...",
      "en": "Applying subtle pitch shift ($1 cents) to audio track to differentiate fingerprint...",
      "ja": "音声トラックに微細なピッチシフト ($1 セント) を適用中...",
      "ko": "오디오 트랙에 미세 피치 시프트 ($1 센트) 적용 중...",
      "vi": "Đang áp dụng điều chỉnh cao độ ($1 cents) cho dải âm thanh...",
      "th": "กำลังปรับระดับเสียงในแทร็กเสียง ($1 เซนต์)...",
      "id": "Menerapkan pitch shift halus ($1 sen) pada trek audio...",
      "es": "Aplicando cambio sutil de tono ($1 cents) a la pista de audio...",
      "fr": "Application d'un léger changement de hauteur ($1 cents) à la piste audio...",
      "pt": "Aplicando alteração sutil de tom ($1 cents) na faixa de áudio...",
      "de": "Subtile Tonhöhenänderung ($1 Cents) auf die Tonspur anwenden...",
      "it": "Applicazione di un leggero cambio di tonalità ($1 cents) alla traccia audio...",
      "ru": "Применение питч-шифта ($1 центов) к аудиодорожке...",
      "tr": "Ses parçasına ince ton kaydırma ($1 cent) uygulanıyor...",
    }
  },
  {
    regex: /【(.*?)】代理上传成功! 耗时[:：]\s*(.*?)s \| 地址[:：]\s*(.*)/g,
    translations: {
      "zh": "【$1】代理上传成功! 耗时: $2s | 地址: $3",
      "en": "[$1] proxy upload successful! Time: $2s | URL: $3",
      "ja": "【$1】プロキシアップロード成功! 所要時間: $2s | URL: $3",
      "ko": "【$1】 프록시 업로드 성공! 소요 시간: $2s | URL: $3",
      "vi": "[$1] tải lên qua proxy thành công! Thời gian: $2s | URL: $3",
      "th": "[$1] อัปโหลดผ่านพร็อกซีสำเร็จ! ใช้เวลา: $2 วินาที | URL: $3",
      "id": "[$1] unggah proksi berhasil! Waktu: $2s | URL: $3",
      "es": "¡[$1] carga proxy exitosa! Tiempo: $2s | URL: $3",
      "fr": "Téléversement proxy [$1] réussi ! Temps : $2s | URL : $3",
      "pt": "Upload por proxy de [$1] bem-sucedido! Tempo: $2s | URL: $3",
      "de": "Proxy-Upload für [$1] erfolgreich! Dauer: $2s | URL: $3",
      "it": "Caricamento proxy di [$1] riuscito! Tempo: $2s | URL: $3",
      "ru": "Загрузка через прокси [$1] успешна! Время: $2с | URL: $3",
      "tr": "[$1] vekil yüklemesi başarılı! Süre: $2s | URL: $3",
    }
  },
  {
    regex: /【(.*?)】本地直传成功[:：]\s*(.*)/g,
    translations: {
      "zh": "【$1】本地直传成功: $2",
      "en": "[$1] local direct upload successful: $2",
      "ja": "【$1】ローカル直接アップロード成功: $2",
      "ko": "【$1】 로컬 직송 성공: $2",
      "vi": "[$1] tải trực tiếp cục bộ thành công: $2",
      "th": "[$1] อัปโหลดตรงในเครื่องสำเร็จ: $2",
      "id": "[$1] unggah langsung lokal berhasil: $2",
      "es": "[$1] Carga directa local exitosa: $2",
      "fr": "Téléversement direct local [$1] réussi : $2",
      "pt": "Upload direto local de [$1] bem-sucedido: $2",
      "de": "Direkter lokaler Upload für [$1] erfolgreich: $2",
      "it": "Caricamento diretto locale di [$1] riuscito: $2",
      "ru": "Прямая локальная загрузка [$1] успешна: $2",
      "tr": "[$1] yerel doğrudan yükleme başarılı: $2",
    }
  },
  {
    regex: /(?:🏆\s*)?任务 \[(.*?)\] (\d+) 个多语言视频全部处理并发布完成!/g,
    translations: {
      "zh": "🏆 任务 [$1] $2 个多语言视频全部处理并发布完成!",
      "en": "🏆 Task [$1] all $2 multilingual videos processed and published!",
      "ja": "🏆 タスク [$1] 全 $2 本の多言語動画の処理と公開が完了しました!",
      "ko": "🏆 작업 [$1] 총 $2개 다국어 동영상 처리 및 게시 완료!",
      "vi": "🏆 Nhiệm vụ [$1] tất cả $2 video đa ngôn ngữ đã xử lý và xuất bản xong!",
      "th": "🏆 งาน [$1] ทั้งหมด $2 วิดีโอหลายภาษาประมวลผลและเผยแพร่เสร็จสมบูรณ์!",
      "id": "🏆 Tugas [$1] semua $2 video multibahasa telah diproses dan dipublikasikan!",
      "es": "🏆 ¡Tarea [$1] procesada y publicada para los $2 videos multilingües!",
      "fr": "🏆 Tâche [$1] : les $2 vidéos multilingues ont été traitées et publiées !",
      "pt": "🏆 Tarefa [$1]: todos os $2 vídeos multilíngues processados e publicados!",
      "de": "🏆 Aufgabe [$1]: Alle $2 mehrsprachigen Videos verarbeitet und veröffentlicht!",
      "it": "🏆 Attività [$1]: tutti i $2 video multilingue elaborati e pubblicati!",
      "ru": "🏆 Задача [$1]: все $2 мультиязычных видео успешно обработаны и опубликованы!",
      "tr": "🏆 Görev [$1] tüm $2 çok dilli video işlendi ve yayınlandı!",
    }
  },
  {
    regex: /(?:📝\s*)?正在向服务端同步状态为「渲染完成 \(video_finished\)」\.\.\./g,
    translations: {
      "zh": "📝 正在向服务端同步状态为「渲染完成 (video_finished)」...",
      "en": "📝 Syncing status [video_finished] to server...",
      "ja": "📝 サーバーにステータス「レンダリング完了 (video_finished)」を同期中...",
      "ko": "📝 서버로 상태 [video_finished] 동기화 중...",
      "vi": "📝 Đang đồng bộ trạng thái [video_finished] với máy chủ...",
      "th": "📝 กำลังซิงค์สถานะ [video_finished] ไปยังเซิร์ฟเวอร์...",
      "id": "📝 Menyinkronkan status [video_finished] ke server...",
      "es": "📝 Sincronizando estado [video_finished] con el servidor...",
      "fr": "📝 Synchronisation du statut [video_finished] avec le serveur...",
      "pt": "📝 Sincronizando status [video_finished] com o servidor...",
      "de": "📝 Status [video_finished] wird mit dem Server synchronisiert...",
      "it": "📝 Sincronizzazione dello stato [video_finished] con il server...",
      "ru": "📝 Синхронизация статуса [video_finished] с сервером...",
      "tr": "📝 [video_finished] durumu sunucuya senkronize ediliyor...",
    }
  },
  {
    regex: /R2\s*上传接口返回失败/g,
    translations: {
      "zh": "R2 上传接口返回失败",
      "en": "R2 upload API returned failure",
      "ja": "R2 アップロード API が失敗を返しました",
      "ko": "R2 업로드 API 실패 반환",
      "vi": "API tải lên R2 trả về lỗi",
      "th": "API อัปโหลด R2 ส่งคืนข้อผิดพลาด",
      "id": "API unggah R2 mengembalikan kegagalan",
      "es": "La API de carga de R2 devolvió un error",
      "fr": "L'API de téléversement R2 a renvoyé un échec",
      "pt": "A API de upload do R2 retornou falha",
      "de": "R2-Upload-API hat einen Fehler gemeldet",
      "it": "L'API di caricamento R2 ha restituito un errore",
      "ru": "API загрузки R2 вернул ошибку",
      "tr": "R2 yükleme API'si hata döndürdü",
    }
  },
  {
    regex: /R2\s*视频上传\s*\((.*?)\)/g,
    translations: {
      "zh": "R2 视频上传 ($1)",
      "en": "R2 video upload ($1)",
      "ja": "R2 動画アップロード ($1)",
      "ko": "R2 비디오 업로드 ($1)",
      "vi": "Tải video lên R2 ($1)",
      "th": "อัปโหลดวิดีโอ R2 ($1)",
      "id": "Unggah video R2 ($1)",
      "es": "Subida de video a R2 ($1)",
      "fr": "Téléversement vidéo R2 ($1)",
      "pt": "Upload de vídeo no R2 ($1)",
      "de": "R2-Video-Upload ($1)",
      "it": "Caricamento video R2 ($1)",
      "ru": "Загрузка видео в R2 ($1)",
      "tr": "R2 video yükleme ($1)",
    }
  },
  {
    regex: /Remotion\s*打包失败[，,]\s*退出码[:：]\s*(.*)/g,
    translations: {
      "zh": "Remotion 打包失败，退出码: $1",
      "en": "Remotion bundle failed, exit code: $1",
      "ja": "Remotion バンドル失敗、終了コード: $1",
      "ko": "Remotion 번들 실패, 종료 코드: $1",
      "vi": "Đóng gói Remotion thất bại, mã thoát: $1",
      "th": "การบันเดิล Remotion ล้มเหลว รหัสออก: $1",
      "id": "Bundling Remotion gagal, kode keluar: $1",
      "es": "Fallo al empaquetar Remotion, código de salida: $1",
      "fr": "Échec du paquet Remotion, code de sortie : $1",
      "pt": "Falha no empacotamento do Remotion, código de saída: $1",
      "de": "Remotion-Bundle fehlgeschlagen, Exit-Code: $1",
      "it": "Creazione bundle Remotion non riuscita, codice di uscita: $1",
      "ru": "Сборка Remotion не удалась, код выхода: $1",
      "tr": "Remotion paketleme başarısız, çıkış kodu: $1",
    }
  },
  {
    regex: /Remotion\s*渲染进程异常退出[，,]\s*状态码[:：]\s*(.*)/g,
    translations: {
      "zh": "Remotion 渲染进程异常退出，状态码: $1",
      "en": "Remotion render process exited unexpectedly, status code: $1",
      "ja": "Remotion レンダリングプロセスが異常終了しました。ステータスコード: $1",
      "ko": "Remotion 렌더링 프로세스 비정상 종료, 상태 코드: $1",
      "vi": "Tiến trình kết xuất Remotion thoát bất thường, mã trạng thái: $1",
      "th": "กระบวนการเรนเดอร์ Remotion สิ้นสุดอย่างผิดปกติ รหัสสถานะ: $1",
      "id": "Proses render Remotion keluar tidak normal, kode status: $1",
      "es": "El proceso de renderizado Remotion finalizó de forma anormal, código de estado: $1",
      "fr": "Le processus de rendu Remotion s'est arrêté anormalement, code d'état : $1",
      "pt": "O processo de renderização Remotion saiu anormalmente, código de status: $1",
      "de": "Remotion-Render-Prozess abnormal beendet, Statuscode: $1",
      "it": "Il processo di rendering Remotion è terminato in modo anomalo, codice di stato: $1",
      "ru": "Процесс рендеринга Remotion завершился аварийно, код состояния: $1",
      "tr": "Remotion işleme süreci anormal şekilde sonlandı, durum kodu: $1",
    }
  },
  {
    regex: /SSE\s*监听主线程异常[:：]\s*(.*)/g,
    translations: {
      "zh": "SSE 监听主线程异常: $1",
      "en": "SSE listener main thread error: $1",
      "ja": "SSE リスナーのメインスレッドエラー: $1",
      "ko": "SSE 수신 메인 스레드 오류: $1",
      "vi": "Lỗi luồng chính của trình nghe SSE: $1",
      "th": "ข้อผิดพลาดเธรดหลักตัวฟัง SSE: $1",
      "id": "Kesalahan utas utama pendengar SSE: $1",
      "es": "Error en el subproceso principal del escucha SSE: $1",
      "fr": "Erreur du thread principal de l'écouteur SSE : $1",
      "pt": "Erro no thread principal do listener SSE: $1",
      "de": "Fehler im Haupt-Thread des SSE-Listeners: $1",
      "it": "Errore del thread principale del listener SSE: $1",
      "ru": "Ошибка основного потока слушателя SSE: $1",
      "tr": "SSE dinleyici ana iş parçacığı hatası: $1",
    }
  },
  {
    regex: /SSE\s*长连接中断[:：]\s*(.*?)[，,]\s*5\s*秒后自动重连\.\.\./g,
    translations: {
      "zh": "SSE 长连接中断: $1，5秒后自动重连...",
      "en": "SSE connection interrupted: $1, reconnecting in 5s...",
      "ja": "SSE 接続が中断されました: $1、5秒後に自動再接続...",
      "ko": "SSE 연결 중단됨: $1, 5초 후 자동 재연결...",
      "vi": "Kết nối SSE bị gián đoạn: $1, tự động kết nối lại sau 5 giây...",
      "th": "การเชื่อมต่อ SSE ขัดข้อง: $1 กำลังเชื่อมต่อใหม่ใน 5 วินาที...",
      "id": "Koneksi SSE terputus: $1, menyambung ulang otomatis dalam 5 detik...",
      "es": "Conexión SSE interrumpida: $1, reconectando automáticamente en 5 s...",
      "fr": "Connexion SSE interrompue : $1, reconnexion automatique dans 5 s...",
      "pt": "Conexão SSE interrompida: $1, reconectando automaticamente em 5 s...",
      "de": "SSE-Verbindung unterbrochen: $1, automatische Wiederverbindung in 5 s...",
      "it": "Connessione SSE interrotta: $1, riconnessione automatica tra 5 s...",
      "ru": "Соединение SSE прервано: $1, автоповтор через 5 сек...",
      "tr": "SSE bağlantısı kesildi: $1, 5 saniye içinde otomatik yeniden bağlanılıyor...",
    }
  },
  {
    regex: /\[重试\s*(\d+\/\d+)\]\s*(.*?)\s*发生异常[:：]\s*(.*?)[，,]\s*([\d.]+)\s*秒后重试\.\.\./g,
    translations: {
      "zh": "[重试 $1] $2 发生异常: $3，$4秒后重试...",
      "en": "[Retry $1] $2 exception: $3, retrying in $4s...",
      "ja": "[再試行 $1] $2 例外が発生しました: $3、$4秒後に再試行...",
      "ko": "[재시도 $1] $2 예외 발생: $3, $4초 후 재시도...",
      "vi": "[Thử lại $1] $2 xảy ra ngoại lệ: $3, thử lại sau $4 giây...",
      "th": "[ลองใหม่ $1] $2 เกิดข้อผิดพลาด: $3 ลองใหม่ใน $4 วินาที...",
      "id": "[Coba lagi $1] $2 pengecualian: $3, mencoba lagi dalam $4 dtk...",
      "es": "[Reintento $1] Excepción en $2: $3, reintentando en $4 s...",
      "fr": "[Nouvel essai $1] Exception pour $2 : $3, nouvel essai dans $4 s...",
      "pt": "[Nova tentativa $1] Exceção em $2: $3, tentando novamente em $4 s...",
      "de": "[Wiederholung $1] Ausnahme bei $2: $3, erneuter Versuch in $4 s...",
      "it": "[Nuovo tentativo $1] Eccezione in $2: $3, nuovo tentativo tra $4 s...",
      "ru": "[Повтор $1] Исключение в $2: $3, повтор через $4 с...",
      "tr": "[Yeniden Dene $1] $2 istisnası: $3, $4 sn içinde yeniden deneniyor...",
    }
  },
  {
    regex: /☁️\s*检测到本地开发\s*R2\s*密钥配置[，,]?\s*正在通过【本地直传通道】上传\s*(\d+)\s*个多语言视频至\s*Cloudflare\s*R2\.\.\./g,
    translations: {
      "zh": "☁️ 检测到本地开发 R2 密钥配置，正在通过【本地直传通道】上传 $1 个多语言视频至 Cloudflare R2...",
      "en": "☁️ Local R2 config detected, uploading $1 multilingual videos to Cloudflare R2 via local direct channel...",
      "ja": "☁️ ローカル R2 設定を検出、直接アップロード経由で $1 本の動画を Cloudflare R2 にアップロード中...",
      "ko": "☁️ 로컬 R2 설정 감지됨, 로컬 직송 채널을 통해 $1개 다국어 비디오를 Cloudflare R2로 업로드 중...",
      "vi": "☁️ Đã phát hiện cấu hình R2 cục bộ, đang tải $1 video đa ngôn ngữ lên Cloudflare R2 qua kênh trực tiếp...",
      "th": "☁️ ตรวจพบการกำหนดค่า R2 ในเครื่อง กำลังอัปโหลดวิดีโอหลายภาษา $1 รายการไปยัง Cloudflare R2...",
      "id": "☁️ Konfigurasi R2 lokal terdeteksi, mengunggah $1 video multibahasa ke Cloudflare R2 via saluran langsung...",
      "es": "☁️ Configuración local de R2 detectada, subiendo $1 videos a Cloudflare R2 vía canal directo...",
      "fr": "☁️ Configuration R2 locale détectée, téléversement de $1 vidéos multilingues vers Cloudflare R2...",
      "pt": "☁️ Configuração R2 local detectada, enviando $1 vídeos para Cloudflare R2 via canal direto...",
      "de": "☁️ Lokale R2-Konfiguration erkannt, lade $1 mehrsprachige Videos über direkten Kanal zu Cloudflare R2 hoch...",
      "it": "☁️ Rilevata configurazione R2 locale, caricamento di $1 video multilingue su Cloudflare R2...",
      "ru": "☁️ Обнаружена локальная конфигурация R2, загрузка $1 мультиязычных видео в Cloudflare R2...",
      "tr": "☁️ Yerel R2 yapılandırması algılandı, $1 çok dilli video doğrudan Cloudflare R2'ye yükleniyor...",
    }
  },
  {
    regex: /单次运行模式完成，退出。/g,
    translations: {
      "zh": "单次运行模式完成，退出。",
      "en": "Single run mode finished, exiting.",
      "ja": "単一実行モードが完了しました。終了します。",
      "ko": "단일 실행 모드가 완료되었습니다. 종료합니다.",
      "vi": "Chế độ chạy một lần hoàn tất, đang thoát.",
      "th": "โหมดการทำงานครั้งเดียวเสร็จสมบูรณ์ กำลังออก",
      "id": "Mode sekali jalan selesai, keluar.",
      "es": "Modo de ejecución única completado, saliendo.",
      "fr": "Mode d'exécution unique terminé, fermeture.",
      "pt": "Modo de execução única concluído, saindo.",
      "de": "Einzellaufmodus abgeschlossen, wird beendet.",
      "it": "Modalità di esecuzione singola completata, uscita.",
      "ru": "Режим однократного запуска завершен, выход.",
      "tr": "Tek seferlik çalışma modu tamamlandı, çıkılıyor.",
    }
  },
  {
    regex: /🌐\s*正在通过【服务端安全代理上传通道】同步\s*(\d+)\s*个多语言视频\.\.\./g,
    translations: {
      "zh": "🌐 正在通过【服务端安全代理上传通道】同步 $1 个多语言视频...",
      "en": "🌐 Synchronizing $1 multilingual videos via server secure proxy channel...",
      "ja": "🌐 サーバーセキュアプロキシ経由で $1 個のマルチ言語動画を同期中...",
      "ko": "🌐 서버 보안 프록시 채널을 통해 $1개 다국어 비디오 동기화 중...",
      "vi": "🌐 Đang đồng bộ $1 video đa ngôn ngữ qua kênh proxy bảo mật của máy chủ...",
      "th": "🌐 กำลังซิงค์วิดีโอหลายภาษา $1 รายการผ่านช่องทางพร็อกซีความปลอดภัยของเซิร์ฟเวอร์...",
      "id": "🌐 Menyinkronkan $1 video multibahasa melalui saluran proksi aman server...",
      "es": "🌐 Sincronizando $1 videos multilingües mediante canal proxy seguro del servidor...",
      "fr": "🌐 Synchronisation de $1 vidéos multilingues via le canal proxy sécurisé du serveur...",
      "pt": "🌐 Sincronizando $1 vídeos multilíngues via canal proxy seguro do servidor...",
      "de": "🌐 Synchronisiere $1 mehrsprachige Videos über den sicheren Server-Proxy-Kanal...",
      "it": "🌐 Sincronizzazione di $1 video multilingue tramite canale proxy sicuro del server...",
      "ru": "🌐 Синхронизация $1 мультиязычных видео через защищенный прокси сервера...",
      "tr": "🌐 Güvenli sunucu proxy kanalı aracılığıyla $1 çok dilli video senkronize ediliyor...",
    }
  },
  {
    regex: /🎉\s*全部\s*(\d+)\s*个语言版本视频渲染完成!\s*总渲染耗时[:：]\s*([\d.]+)s/g,
    translations: {
      "zh": "🎉 全部 $1 个语言版本视频渲染完成! 总渲染耗时: $2s",
      "en": "🎉 All $1 language versions render finished! Total duration: $2s",
      "ja": "🎉 全 $1 言語バージョンのレンダリングが完了しました! 合計所要時間: $2s",
      "ko": "🎉 전체 $1개 언어 버전 렌더링 완료! 총 소요 시간: $2s",
      "vi": "🎉 Hoàn tất kết xuất toàn bộ $1 phiên bản ngôn ngữ! Tổng thời gian: $2s",
      "th": "🎉 เรนเดอร์วิดีโอครบทั้ง $1 ภาษาแล้ว! เวลาทั้งหมด: $2 วินาที",
      "id": "🎉 Semua $1 versi bahasa selesai dirender! Total durasi: $2s",
      "es": "🎉 ¡Renderizado completado para las $1 versiones de idioma! Duración total: $2s",
      "fr": "🎉 Rendu terminé pour les $1 versions linguistiques ! Durée totale : $2s",
      "pt": "🎉 Renderização concluída para todas as $1 versões de idioma! Duração total: $2s",
      "de": "🎉 Alle $1 Sprachversionen erfolgreich gerendert! Gesamtdauer: $2s",
      "it": "🎉 Rendering completato per tutte le $1 versioni linguistiche! Durata totale: $2s",
      "ru": "🎉 Рендеринг всех $1 языковых версий завершен! Общее время: $2s",
      "tr": "🎉 Tüm $1 dil sürümünün işlemesi tamamlandı! Toplam süre: $2s",
    }
  },
  {
    regex: /🎬\s*根据任务语言设定检测到\s*(\d+)\s*种渲染版本[，,]?\s*即将开始渲染[:：]?/g,
    translations: {
      "zh": "🎬 根据任务语言设定检测到 $1 种渲染版本，即将开始渲染:",
      "en": "🎬 Detected $1 render versions based on task settings, starting render:",
      "ja": "🎬 タスク設定に基づき $1 種類のレンダリングバージョンを検出、レンダリングを開始:",
      "ko": "🎬 작업 언어 설정에 따라 $1개 렌더링 버전 감지됨, 렌더링 시작:",
      "vi": "🎬 Đã phát hiện $1 phiên bản kết xuất theo cài đặt tác vụ, bắt đầu kết xuất:",
      "th": "🎬 ตรวจพบเวอร์ชันการเรนเดอร์ $1 เวอร์ชันตามการตั้งค่างาน กำลังเริ่มเรนเดอร์:",
      "id": "🎬 Terdeteksi $1 versi render berdasarkan pengaturan tugas, memulai rendering:",
      "es": "🎬 Detectadas $1 versiones de renderizado según configuración, iniciando:",
      "fr": "🎬 Détection de $1 versions de rendu basées sur les paramètres, démarrage du rendu :",
      "pt": "🎬 Detectadas $1 versões de renderização com base nas configurações, iniciando:",
      "de": "🎬 $1 Rendering-Versionen basierend auf den Aufgabeneinstellungen erkannt, Rendering wird gestartet:",
      "it": "🎬 Rilevate $1 versioni di rendering in base alle impostazioni, avvio del rendering:",
      "ru": "🎬 Обнаружено $1 версий рендеринга на основе настроек задачи, запуск рендеринга:",
      "tr": "🎬 Görev ayarlarına göre $1 işleme sürümü algılandı, işleme başlatılıyor:",
    }
  },
  {
    regex: /🔔\s*\[SSE\s*实时下发\]\s*收到新视频渲染任务[:：]?\s*\[(.*?)\]\s*(.*?)\s*vs\s*(.*)/g,
    translations: {
      "zh": "🔔 [SSE 实时下发] 收到新视频渲染任务: [$1] $2 vs $3",
      "en": "🔔 [SSE Realtime] Received new video render task: [$1] $2 vs $3",
      "ja": "🔔 [SSE 配信] 新規動画レンダリングタスクを受信: [$1] $2 vs $3",
      "ko": "🔔 [SSE 실시간 수신] 새 비디오 렌더링 작업 수신됨: [$1] $2 vs $3",
      "vi": "🔔 [SSE Thời gian thực] Nhận tác vụ kết xuất video mới: [$1] $2 vs $3",
      "th": "🔔 [SSE เรียลไทม์] ได้รับงานเรนเดอร์วิดีโอใหม่: [$1] $2 vs $3",
      "id": "🔔 [SSE Realtime] Menerima tugas render video baru: [$1] $2 vs $3",
      "es": "🔔 [SSE Tiempo Real] Nueva tarea de renderizado recibida: [$1] $2 vs $3",
      "fr": "🔔 [SSE Temps Réel] Nouvelle tâche de rendu reçue : [$1] $2 vs $3",
      "pt": "🔔 [SSE Tempo Real] Nova tarefa de renderização recebida: [$1] $2 vs $3",
      "de": "🔔 [SSE Echtzeit] Neue Video-Rendering-Aufgabe empfangen: [$1] $2 vs $3",
      "it": "🔔 [SSE Tempo Reale] Nuova attività di rendering ricevuta: [$1] $2 vs $3",
      "ru": "🔔 [SSE Реальное время] Получена новая задача рендеринга: [$1] $2 vs $3",
      "tr": "🔔 [SSE Gerçek Zamanlı] Yeni video işleme görevi alındı: [$1] $2 vs $3",
    }
  },
  {
    regex: /ℹ️\s*已启用\s*--skip-upload\s*选项[，,]?\s*全部视频仅保存在本地。/g,
    translations: {
      "zh": "ℹ️ 已启用 --skip-upload 选项，全部视频仅保存在本地。",
      "en": "ℹ️ Option --skip-upload enabled, all videos saved locally.",
      "ja": "ℹ️ --skip-upload オプションが有効です。すべての動画はローカルにのみ保存されます。",
      "ko": "ℹ️ --skip-upload 옵션이 활성화되었습니다. 모든 비디오는 로컬에만 저장됩니다.",
      "vi": "ℹ️ Tùy chọn --skip-upload đã bật, tất cả video chỉ lưu cục bộ.",
      "th": "ℹ️ เปิดใช้งานตัวเลือก --skip-upload แล้ว วิดีโอทั้งหมดจะถูกบันทึกไว้ในเครื่องเท่านั้น",
      "id": "ℹ️ Opsi --skip-upload diaktifkan, semua video hanya disimpan secara lokal.",
      "es": "ℹ️ Opción --skip-upload habilitada, todos los videos se guardan solo localmente.",
      "fr": "ℹ️ Option --skip-upload activée, toutes les vidéos sont enregistrées uniquement localement.",
      "pt": "ℹ️ Opção --skip-upload ativada, todos os vídeos salvos apenas localmente.",
      "de": "ℹ️ Option --skip-upload aktiviert, alle Videos werden nur lokal gespeichert.",
      "it": "ℹ️ Opzione --skip-upload abilitata, tutti i video salvati solo localmente.",
      "ru": "ℹ️ Включена опция --skip-upload, все видео сохраняются только локально.",
      "tr": "ℹ️ --skip-upload seçeneği etkinleştirildi, tüm videolar yalnızca yerel olarak kaydedildi.",
    }
  },
  {
    regex: /⏳\s*正在向调度端同步状态为[「"“]正在渲染\s*\(rendering\)[」"”]\.\.\./g,
    translations: {
      "zh": "⏳ 正在向调度端同步状态为「正在渲染 (rendering)」...",
      "en": "⏳ Syncing status to scheduler: \"rendering\"...",
      "ja": "⏳ スケジューラーに「レンダリング中 (rendering)」ステータスを同期中...",
      "ko": "⏳ 스케줄러에 '렌더링 중 (rendering)' 상태 동기화 중...",
      "vi": "⏳ Đang đồng bộ trạng thái sang bộ lập lịch: \"đang kết xuất (rendering)\"...",
      "th": "⏳ กำลังซิงค์สถานะไปยังตัวจัดกำหนดการ: \"กำลังเรนเดอร์ (rendering)\"...",
      "id": "⏳ Menyinkronkan status ke penjadwal: \"sedang merender (rendering)\"...",
      "es": "⏳ Sincronizando estado con el programador: \"renderizando (rendering)\"...",
      "fr": "⏳ Synchronisation du statut avec le planificateur : \"rendu en cours (rendering)\"...",
      "pt": "⏳ Sincronizando status com o agendador: \"renderizando (rendering)\"...",
      "de": "⏳ Synchronisiere Status mit Planer: \"Rendering läuft (rendering)\"...",
      "it": "⏳ Sincronizzazione stato con lo scheduler: \"rendering (rendering)\"...",
      "ru": "⏳ Синхронизация статуса с диспетчером: «рендеринг (rendering)»...",
      "tr": "⏳ Zamanlayıcıya durum senkronize ediliyor: \"işleniyor (rendering)\"...",
    }
  },
  {
    regex: /▶️\s*\[(\d+)\/(\d+)\]\s*正在执行【(.*?)】渲染\s*\((.*?)\)\.\.\./g,
    translations: {
      "zh": "▶️ [$1/$2] 正在执行【$3】渲染 ($4)...",
      "en": "▶️ [$1/$2] Executing [$3] rendering ($4)...",
      "ja": "▶️ [$1/$2] 【$3】のレンダリングを実行中 ($4)...",
      "ko": "▶️ [$1/$2] 【$3】 렌더링 실행 중 ($4)...",
      "vi": "▶️ [$1/$2] Đang thực hiện kết xuất [$3] ($4)...",
      "th": "▶️ [$1/$2] กำลังเรนเดอร์ [$3] ($4)...",
      "id": "▶️ [$1/$2] Mengeksekusi rendering [$3] ($4)...",
      "es": "▶️ [$1/$2] Ejecutando renderizado de [$3] ($4)...",
      "fr": "▶️ [$1/$2] Exécution du rendu [$3] ($4)...",
      "pt": "▶️ [$1/$2] Executando renderização de [$3] ($4)...",
      "de": "▶️ [$1/$2] Rendering von [$3] wird ausgeführt ($4)...",
      "it": "▶️ [$1/$2] Esecuzione rendering di [$3] ($4)...",
      "ru": "▶️ [$1/$2] Выполнение рендеринга [$3] ($4)...",
      "tr": "▶️ [$1/$2] [$3] işlemesi yürütülüyor ($4)...",
    }
  },
  {
    regex: /🎯 任务调度范围/g,
    translations: {
      "zh": "🎯 任务调度范围",
      "en": "🎯 Task scheduling scope",
      "ja": "🎯 タスクスケジューリング範囲",
      "ko": "🎯 작업 스케줄링 범위",
      "vi": "🎯 Phạm vi lập lịch tác vụ",
      "th": "🎯 ขอบเขตการจัดตารางงาน",
      "id": "🎯 Cakupan penjadwalan tugas",
      "es": "🎯 Alcance de programación de tareas",
      "fr": "🎯 Portée de planification des tâches",
      "pt": "🎯 Escopo de agendamento de tarefas",
      "de": "🎯 Bereich der Aufgabenplanung",
      "it": "🎯 Ambito di pianificazione delle attività",
      "ru": "🎯 Область планирования задач",
      "tr": "🎯 Görev zamanlama kapsamı",
    }
  },
  {
    regex: /仅限当前登录用户 \(Electron 客户端模式\)/g,
    translations: {
      "zh": "仅限当前登录用户 (Electron 客户端模式)",
      "en": "Current logged-in user only (Electron client mode)",
      "ja": "現在のログインユーザーのみ (Electronクライアントモード)",
      "ko": "현재 로그인한 사용자 전용 (Electron 클라이언트 모드)",
      "vi": "Chỉ người dùng hiện tại đã đăng nhập (Chế độ máy khách Electron)",
      "th": "เฉพาะผู้ใช้ที่เข้าสู่ระบบปัจจุบันเท่านั้น (โหมดไคลเอ็นต์ Electron)",
      "id": "Hanya pengguna yang sedang masuk (Mode klien Electron)",
      "es": "Solo usuario actual conectado (Modo cliente Electron)",
      "fr": "Utilisateur connecté actuel uniquement (Mode client Electron)",
      "pt": "Apenas usuário conectado atual (Modo cliente Electron)",
      "de": "Nur aktuell angemeldeter Benutzer (Electron-Client-Modus)",
      "it": "Solo utente attualmente connesso (Modalità client Electron)",
      "ru": "Только текущий вошедший пользователь (Режим клиента Electron)",
      "tr": "Yalnızca oturum açmış geçerli kullanıcı (Electron istemci modu)",
    }
  },
  {
    regex: /全局任务队列 \(支持渲染所有用户的待处理视频 - CLI 模式\)/g,
    translations: {
      "zh": "全局任务队列 (支持渲染所有用户的待处理视频 - CLI 模式)",
      "en": "Global task queue (Renders pending videos for all users - CLI mode)",
      "ja": "グローバルタスクキュー (全ユーザーの保留中動画のレンダリング対応 - CLIモード)",
      "ko": "전역 작업 큐 (모든 사용자의 대기 중 비디오 렌더링 지원 - CLI 모드)",
      "vi": "Hàng đợi tác vụ toàn cầu (Hiển thị video đang chờ cho tất cả người dùng - Chế độ CLI)",
      "th": "คิวงานส่วนกลาง (เรนเดอร์วิดีโอที่รอดำเนินการของผู้ใช้ทั้งหมด - โหมด CLI)",
      "id": "Antrean tugas global (Merender video tertunda untuk semua pengguna - Mode CLI)",
      "es": "Cola de tareas global (Renderiza videos pendientes para todos los usuarios - Modo CLI)",
      "fr": "File d'attente globale des tâches (Rendu des vidéos en attente pour tous les utilisateurs - Mode CLI)",
      "pt": "Fila global de tarefas (Renderiza vídeos pendentes para todos os usuários - Modo CLI)",
      "de": "Globale Aufgabenwarteschlange (Rendert ausstehende Videos für alle Benutzer - CLI-Modus)",
      "it": "Coda globale delle attività (Esegue il rendering dei video in sospeso per tutti gli utenti - Modalità CLI)",
      "ru": "Глобальная очередь задач (Рендеринг ожидающих видео для всех пользователей - Режим CLI)",
      "tr": "Genel görev kuyruğu (Tüm kullanıcılar için bekleyen videoları işler - CLI modu)",
    }
  },
  {
    regex: /⚡\s*\[流水线接续抢单\]\s*成功锁定待渲染任务:\s*(.*?)\s*\[(.*?)\]\s*(.*)/g,
    translations: {
      "zh": "⚡ [流水线接续抢单] 成功锁定待渲染任务: $1 [$2] $3",
      "en": "⚡ [Pipeline Continuous Claiming] Claimed pending render task: $1 [$2] $3",
      "ja": "⚡ [パイプライン継続取得] レンダリング待ちタスクを確保: $1 [$2] $3",
      "ko": "⚡ [파이프라인 연속 작업 확보] 렌더링 대기 작업 잠금 완료: $1 [$2] $3",
      "vi": "⚡ [Nhận tác vụ liên tục] Đã khóa tác vụ kết xuất chờ: $1 [$2] $3",
      "th": "⚡ [รับงานต่อเนื่อง] ล็อกงานเรนเดอร์ที่รอดำเนินการแล้ว: $1 [$2] $3",
      "id": "⚡ [Klaim Berkelanjutan Pipeline] Berhasil mengunci tugas render: $1 [$2] $3",
      "es": "⚡ [Reclamación Continua] Tarea de renderizado bloqueada: $1 [$2] $3",
      "fr": "⚡ [Réclamation Continue] Tâche de rendu verrouillée : $1 [$2] $3",
      "pt": "⚡ [Reivindicação Contínua] Tarefa de renderização bloqueada: $1 [$2] $3",
      "de": "⚡ [Kontinuierliche Übernahme] Render-Aufgabe reserviert: $1 [$2] $3",
      "it": "⚡ [Acquisizione Continua] Attività di rendering bloccata: $1 [$2] $3",
      "ru": "⚡ [Непрерывный захват] Задача на рендеринг заблокирована: $1 [$2] $3",
      "tr": "⚡ [Ardışık Düzen Görev Alma] Bekleyen işleme görevi kilitlendi: $1 [$2] $3",
    }
  },
  {
    regex: /⚡\s*\[轮询抢单\]\s*成功锁定待渲染任务:\s*(.*?)\s*\[(.*?)\]\s*(.*)/g,
    translations: {
      "zh": "⚡ [轮询抢单] 成功锁定待渲染任务: $1 [$2] $3",
      "en": "⚡ [Polling Claim] Claimed pending render task: $1 [$2] $3",
      "ja": "⚡ [ポーリング取得] レンダリング待ちタスクを確保: $1 [$2] $3",
      "ko": "⚡ [폴링 작업 확보] 렌더링 대기 작업 잠금 완료: $1 [$2] $3",
      "vi": "⚡ [Nhận tác vụ thăm dò] Đã khóa tác vụ kết xuất chờ: $1 [$2] $3",
      "th": "⚡ [รับงานแบบโพล] ล็อกงานเรนเดอร์ที่รอดำเนินการแล้ว: $1 [$2] $3",
      "id": "⚡ [Klaim Polling] Berhasil mengunci tugas render: $1 [$2] $3",
      "es": "⚡ [Reclamación por Sondeo] Tarea de renderizado bloqueada: $1 [$2] $3",
      "fr": "⚡ [Réclamation par Scrutation] Tâche de rendu verrouillée : $1 [$2] $3",
      "pt": "⚡ [Reivindicação por Sondagem] Tarefa de renderização bloqueada: $1 [$2] $3",
      "de": "⚡ [Polling-Übernahme] Render-Aufgabe reserviert: $1 [$2] $3",
      "it": "⚡ [Acquisizione Polling] Attività di rendering bloccata: $1 [$2] $3",
      "ru": "⚡ [Захват опросом] Задача на рендеринг заблокирована: $1 [$2] $3",
      "tr": "⚡ [Yoklama Görev Alma] Bekleyen işleme görevi kilitlendi: $1 [$2] $3",
    }
  },
  {
    regex: /(?:🔍\s*)?检测到当前目录缺少图片素材，正在检查是否为共享视频并自动溯源查找原专辑图片\.\.\./g,
    translations: {
      "zh": "🔍 检测到当前目录缺少图片素材，正在检查是否为共享视频并自动溯源查找原专辑图片...",
      "en": "🔍 Missing image assets in current directory, checking if shared video to trace source album images...",
      "ja": "🔍 現在のディレクトリに画像素材が見つかりません。共有アルバムの元画像を追跡確認中...",
      "ko": "🔍 현재 디렉터리에 이미지 에셋이 없습니다. 공유 비디오인지 확인하고 원본 앨범 이미지를 추적 중...",
      "vi": "🔍 Thiếu tài nguyên hình ảnh trong thư mục hiện tại, đang kiểm tra video chia sẻ để tìm hình ảnh gốc...",
      "th": "🔍 ไม่พบรูปภาพในไดเรกทอรีปัจจุบัน กำลังตรวจสอบว่าเป็นวิดีโอที่แชร์และค้นหารูปภาพต้นฉบับ...",
      "id": "🔍 Aset gambar tidak ditemukan di direktori saat ini, memeriksa apakah video bersama untuk melacak gambar asli...",
      "es": "🔍 Faltan recursos de imagen en el directorio actual, verificando si es compartido para rastrear imágenes originales...",
      "fr": "🔍 Images manquantes dans le répertoire actuel, vérification du partage pour récupérer les images sources...",
      "pt": "🔍 Imagens ausentes no diretório atual, verificando compartilhamento para obter imagens originais...",
      "de": "🔍 Bildmaterial im aktuellen Verzeichnis fehlt, prüfe Freigabequelle zum Auffinden der Originalbilder...",
      "it": "🔍 Immagini mancanti nella directory corrente, verifica condivisione per tracciare le immagini sorgente...",
      "ru": "🔍 Изображения отсутствуют в текущем каталоге, проверка общего доступа для поиска исходных изображений...",
      "tr": "🔍 Mevcut dizinde resim materyali eksik, paylaşılan video olup olmadığı kontrol ediliyor ve kaynak albüm resimleri aranıyor...",
    }
  },
  {
    regex: /(?:📂\s*)?成功定位到共享来源专辑: 用户 \[(.*?)\], 路径 \[(.*?)\]/g,
    translations: {
      "zh": "📂 成功定位到共享来源专辑: 用户 [$1], 路径 [$2]",
      "en": "📂 Successfully located source shared album: User [$1], Path [$2]",
      "ja": "📂 共有元アルバムを特定しました: ユーザー [$1], パス [$2]",
      "ko": "📂 공유 원본 앨범 확인 완료: 사용자 [$1], 경로 [$2]",
      "vi": "📂 Đã định vị album nguồn được chia sẻ: Người dùng [$1], Đường dẫn [$2]",
      "th": "📂 ระบุอัลบั้มต้นทางที่แชร์สำเร็จ: ผู้ใช้ [$1], เส้นทาง [$2]",
      "id": "📂 Berhasil menemukan album sumber bersama: Pengguna [$1], Jalur [$2]",
      "es": "📂 Álbum compartido de origen localizado: Usuario [$1], Ruta [$2]",
      "fr": "📂 Album source partagé localisé avec succès : Utilisateur [$1], Chemin [$2]",
      "pt": "📂 Álbum de origem compartilhado localizado: Usuário [$1], Caminho [$2]",
      "de": "📂 Geteiltes Quellalbum erfolgreich ermittelt: Benutzer [$1], Pfad [$2]",
      "it": "📂 Album sorgente condiviso individuato: Utente [$1], Percorso [$2]",
      "ru": "📂 Успешно найден исходный общий альбом: Пользователь [$1], Путь [$2]",
      "tr": "📂 Paylaşılan kaynak albüm başarıyla belirlendi: Kullanıcı [$1], Yol [$2]",
    }
  },
  {
    regex: /(?:📥\s*)?正在从原共享专辑路径下载 01\.png 与 02\.png\.\.\./g,
    translations: {
      "zh": "📥 正在从原共享专辑路径下载 01.png 与 02.png...",
      "en": "📥 Downloading 01.png and 02.png from source shared album path...",
      "ja": "📥 共有元のアルバムパスから 01.png と 02.png をダウンロード中...",
      "ko": "📥 원본 공유 앨범 경로에서 01.png 및 02.png 다운로드 중...",
      "vi": "📥 Đang tải xuống 01.png và 02.png từ đường dẫn album chia sẻ gốc...",
      "th": "📥 กำลังดาวน์โหลด 01.png และ 02.png จากพาธของอัลบั้มที่แชร์...",
      "id": "📥 Mengunduh 01.png dan 02.png dari jalur album sumber bersama...",
      "es": "📥 Descargando 01.png y 02.png desde la ruta del álbum compartido original...",
      "fr": "📥 Téléchargement de 01.png et 02.png depuis le chemin de l'album source...",
      "pt": "📥 Baixando 01.png e 02.png do caminho do álbum compartilhado de origem...",
      "de": "📥 01.png und 02.png aus dem Pfad des geteilten Quellalbums herunterladen...",
      "it": "📥 Download di 01.png e 02.png dal percorso dell'album condiviso sorgente...",
      "ru": "📥 Загрузка 01.png и 02.png из исходного каталога общего альбома...",
      "tr": "📥 Kaynak paylaşılan albüm yolundan 01.png ve 02.png indiriliyor...",
    }
  },
  {
    regex: /(?:✅\s*)?溯源下载成功！已自动获取原共享专辑的 01\.png 与 02\.png 图片素材。/g,
    translations: {
      "zh": "✅ 溯源下载成功！已自动获取原共享专辑的 01.png 与 02.png 图片素材。",
      "en": "✅ Source fallback download successful! Acquired 01.png and 02.png from original shared album.",
      "ja": "✅ 追跡ダウンロード成功！元の共有アルバムから 01.png と 02.png を取得しました。",
      "ko": "✅ 추적 다운로드 성공! 원본 공유 앨범의 01.png 및 02.png 이미지 에셋을 가져왔습니다.",
      "vi": "✅ Tải xuống nguồn thành công! Đã tự động lấy ảnh 01.png và 02.png từ album gốc.",
      "th": "✅ ดาวน์โหลดจากต้นฉบับสำเร็จ! รับรูปภาพ 01.png และ 02.png จากอัลบั้มแชร์เรียบร้อยแล้ว",
      "id": "✅ Unduh sumber berhasil! Mengambil gambar 01.png dan 02.png dari album asli.",
      "es": "✅ ¡Descarga de origen exitosa! Se obtuvieron 01.png y 02.png del álbum compartido original.",
      "fr": "✅ Téléchargement source réussi ! 01.png et 02.png récupérés depuis l'album partagé d'origine.",
      "pt": "✅ Download de origem bem-sucedido! Imagens 01.png e 02.png obtidas do álbum original.",
      "de": "✅ Quell-Download erfolgreich! 01.png und 02.png aus Original-Freigabealbum bezogen.",
      "it": "✅ Download sorgente riuscito! 01.png e 02.png recuperati dall'album originale condiviso.",
      "ru": "✅ Успешная загрузка из источника! Автоматически получены изображения 01.png и 02.png из общего альбома.",
      "tr": "✅ Kaynak indirme başarılı! Orijinal paylaşılan albümden 01.png ve 02.png resimleri alındı.",
    }
  },
  {
    regex: /⚠️?\s*\[(?:内存|资源)告警\]\s*2x\s*并发下系统(?:内存|资源)受限\s*\(.*?\)/g,
    translations: {
      "zh": "⚠️ [内存告警] 2x 并发下系统资源受限 (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
      "en": "⚠️ [Resource Warning] System resources constrained at 2x concurrency (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
      "ja": "⚠️ [リソース警告] 2x 並列でシステムリソースが制限されました (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
      "ko": "⚠️ [리소스 경고] 2x 동시성에서 시스템 리소스가 제한되었습니다 (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
      "vi": "⚠️ [Cảnh báo tài nguyên] Tài nguyên hệ thống bị hạn chế ở mức 2x (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
      "th": "⚠️ [คำเตือนทรัพยากร] ทรัพยากรระบบจำกัดที่การทำงานพร้อมกัน 2x (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
      "id": "⚠️ [Peringatan Sumber Daya] Sumber daya sistem terbatas pada konkurensi 2x (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
      "es": "⚠️ [Advertencia de recursos] Recursos del sistema limitados en concurrencia 2x (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
      "fr": "⚠️ [Avertissement ressources] Ressources système limitées à 2x (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
      "pt": "⚠️ [Aviso de recursos] Recursos do sistema limitados em concorrência 2x (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
      "de": "⚠️ [Ressourcenwarnung] Systemressourcen begrenzt bei 2x Parallelität (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
      "it": "⚠️ [Avviso risorse] Risorse di sistema limitate a concorrenza 2x (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
      "ru": "⚠️ [Предупреждение о ресурсах] Ограничение системных ресурсов при параллелизме 2x (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
      "tr": "⚠️ [Kaynak Uyarısı] 2x eşzamanlılıkta sistem kaynakları yetersiz (ERR_INSUFFICIENT_RESOURCES / malloc failed)",
    }
  },
  {
    regex: /⚠️\s*检测到渲染内存不足 \(Out of memory \/ malloc failed\)，正在自动降级并发度为 1x 并重新尝试渲染\.\.\./g,
    translations: {
      "zh": "⚠️ 检测到渲染内存不足 (Out of memory / malloc failed)，正在自动降级并发度为 1x 并重新尝试渲染...",
      "en": "⚠️ Detected out-of-memory condition, automatically reducing concurrency to 1x and retrying...",
      "ja": "⚠️ メモリ不足を検出しました。並列度を 1x に自動縮小して再試行中...",
      "ko": "⚠️ 렌더링 메모리 부족 감지, 동시성을 1x로 자동 축소하고 재시도 중...",
      "vi": "⚠️ Phát hiện thiếu bộ nhớ kết xuất, tự động giảm luồng xuống 1x và thử lại...",
      "th": "⚠️ ตรวจพบหน่วยความจำไม่เพียงพอ กำลังลดการทำงานพร้อมกันเป็น 1x และลองใหม่...",
      "id": "⚠️ Terdeteksi kekurangan memori render, otomatis menurunkan konkurensi ke 1x dan mencoba lagi...",
      "es": "⚠️ Memoria insuficiente detectada, reduciendo concurrencia a 1x y reintentando...",
      "fr": "⚠️ Mémoire insuffisante détectée, réduction de la concurrence à 1x et nouvel essai...",
      "pt": "⚠️ Memória insuficiente detectada, reduzindo concorrência para 1x e tentando novamente...",
      "de": "⚠️ Speichermangel beim Rendering erkannt, reduziere Parallelität auf 1x und versuche erneut...",
      "it": "⚠️ Memoria insufficiente rilevata, riduzione concorrenza a 1x e nuovo tentativo...",
      "ru": "⚠️ Обнаружена нехватка памяти при рендеринге, снижение параллелизма до 1x и повтор...",
      "tr": "⚠️ İşleme bellek yetersizliği algılandı, eşzamanlılık 1x'e düşürülüp yeniden deneniyor...",
    }
  },
  {
    regex: /检测到渲染内存不足 \(Out of memory \/ malloc failed\)/g,
    translations: {
      "zh": "检测到渲染内存不足 (Out of memory / malloc failed)",
      "en": "Detected out-of-memory condition (Out of memory / malloc failed)",
      "ja": "レンダリング時のメモリ不足を検出 (Out of memory / malloc failed)",
      "ko": "렌더링 메모리 부족 감지 (Out of memory / malloc failed)",
      "vi": "Phát hiện lỗi thiếu bộ nhớ kết xuất (Out of memory / malloc failed)",
      "th": "ตรวจพบหน่วยความจำไม่เพียงพอสำหรับการเรนเดอร์ (Out of memory / malloc failed)",
      "id": "Terdeteksi memori render tidak mencukupi (Out of memory / malloc failed)",
      "es": "Se detectó memoria insuficiente durante el renderizado (Out of memory / malloc failed)",
      "fr": "Mémoire insuffisante détectée lors du rendu (Out of memory / malloc failed)",
      "pt": "Memória insuficiente detectada durante a renderização (Out of memory / malloc failed)",
      "de": "Speichermangel beim Rendering erkannt (Out of memory / malloc failed)",
      "it": "Memoria insufficiente rilevata durante il rendering (Out of memory / malloc failed)",
      "ru": "Обнаружена нехватка памяти при рендеринге (Out of memory / malloc failed)",
      "tr": "İşleme sırasında yetersiz bellek algılandı (Out of memory / malloc failed)",
    }
  },
  {
    regex: /检测到 Chromium 内存不足 \(Out of memory\)，正在自动降级并发度为 1x 并重新尝试渲染\.\.\./g,
    translations: {
      "zh": "检测到 Chromium 内存不足 (Out of memory)，正在自动降级并发度为 1x 并重新尝试渲染...",
      "en": "Detected Chromium out of memory, automatically reducing concurrency to 1x and retrying...",
      "ja": "Chromium のメモリ不足を検出しました。並列度を 1x に自動縮小して再試行中...",
      "ko": "Chromium 메모리 부족 감지, 동시성을 1x로 자동 축소하고 재시도 중...",
      "vi": "Phát hiện Chromium thiếu bộ nhớ, tự động giảm số luồng xuống 1x và thử lại...",
      "th": "ตรวจพบหน่วยความจำ Chromium ไม่เพียงพอ กำลังลดการทำงานพร้อมกันเป็น 1x และลองใหม่...",
      "id": "Terdeteksi Chromium kehabisan memori, otomatis menurunkan konkurensi ke 1x dan mencoba lagi...",
      "es": "Memoria insuficiente de Chromium detectada, reduciendo automáticamente la concurrencia a 1x y reintentando...",
      "fr": "Mémoire Chromium insuffisante détectée, réduction de la concurrence à 1x et nouvel essai...",
      "pt": "Memória insuficiente do Chromium detectada, reduzindo a concorrência para 1x e tentando novamente...",
      "de": "Chromium-Speichermangel erkannt, Parallelität automatisch auf 1x reduziert und erneuter Versuch...",
      "it": "Memoria insufficiente di Chromium rilevata, riduzione automatica della concorrenza a 1x e nuovo tentativo...",
      "ru": "Обнаружена нехватка памяти Chromium, автоматическое снижение параллелизма до 1x и повторная попытка...",
      "tr": "Chromium bellek yetersizliği algılandı, eşzamanlılık otomatik olarak 1x'e düşürülüyor ve yeniden deneniyor...",
    }
  },
  {
    regex: /降级并发重试渲染仍然失败[:：]\s*(.*)/g,
    translations: {
      "zh": "降级并发重试渲染仍然失败: $1",
      "en": "Retry render after reducing concurrency still failed: $1",
      "ja": "並列度を下げて再試行しましたがレンダリングに失敗しました: $1",
      "ko": "동시성 축소 후 재시도 렌더링이 여전히 실패했습니다: $1",
      "vi": "Thử lại kết xuất sau khi giảm đồng thời vẫn thất bại: $1",
      "th": "ลองเรนเดอร์ใหม่หลังลดการทำงานพร้อมกันยังคงล้มเหลว: $1",
      "id": "Mencoba kembali merender setelah menurunkan konkurensi masih gagal: $1",
      "es": "El reintento de renderizado tras reducir la concurrencia aún falló: $1",
      "fr": "Nouvel essai de rendu après réduction de la concurrence toujours échoué : $1",
      "pt": "A nova tentativa de renderização após reduzir a concorrência ainda falhou: $1",
      "de": "Wiederholter Rendering-Versuch nach Reduzierung der Parallelität fehlgeschlagen: $1",
      "it": "Nuovo tentativo di rendering dopo la riduzione della concorrenza non riuscito: $1",
      "ru": "Повторная попытка рендеринга после снижения параллелизма не удалась: $1",
      "tr": "Eşzamanlılığı azalttıktan sonra işlemeyi yeniden deneme başarısız oldu: $1",
    }
  },
  {
    regex: /(?:✅\s*)?降级并发度 1x 重新渲染成功!/g,
    translations: {
      "zh": "✅ 降级并发度 1x 重新渲染成功!",
      "en": "✅ Successfully re-rendered after reducing concurrency to 1x!",
      "ja": "✅ 並列度を 1x に縮小して再レンダリングに成功しました!",
      "ko": "✅ 동시성을 1x로 축소한 후 재렌더링에 성공했습니다!",
      "vi": "✅ Kết xuất lại thành công sau khi giảm đồng thời xuống 1x!",
      "th": "✅ เรนเดอร์ใหม่สำเร็จหลังจากลดการทำงานพร้อมกันเป็น 1x!",
      "id": "✅ Berhasil merender ulang setelah menurunkan konkurensi ke 1x!",
      "es": "✅ ¡Renderizado nuevamente con éxito tras reducir la concurrencia a 1x!",
      "fr": "✅ Rendu réussi après réduction de la concurrence à 1x !",
      "pt": "✅ Renderização bem-sucedida após reduzir a concorrência para 1x!",
      "de": "✅ Erfolgreich erneut gerendert nach Reduzierung der Parallelität auf 1x!",
      "it": "✅ Rendering completato con successo dopo aver ridotto la concorrenza a 1x!",
      "ru": "✅ Повторный рендеринг успешно завершен после снижения параллелизма до 1x!",
      "tr": "✅ Eşzamanlılık 1x'e düşürüldükten sonra yeniden işleme başarılı!",
    }
  },
  {
    regex: /⚠️ 同类型错误 \[(.*?)\] 连续出现 \((\d+)\/(\d+)\) 次/g,
    translations: {
      "zh": "⚠️ 同类型错误 [$1] 连续出现 ($2/$3) 次",
      "en": "⚠️ Consecutive error of the same type [$1] occurred ($2/$3) times",
      "ja": "⚠️ 同じ種類のエラー [$1] が連続で ($2/$3) 回発生しました",
      "ko": "⚠️ 동일한 유형의 오류 [$1]가 연속 ($2/$3)회 발생했습니다",
      "vi": "⚠️ Lỗi cùng loại [$1] xuất hiện liên tiếp ($2/$3) lần",
      "th": "⚠️ ข้อผิดพลาดประเภทเดียวกัน [$1] เกิดขึ้นติดต่อกัน ($2/$3) ครั้ง",
      "id": "⚠️ Kesalahan jenis yang sama [$1] terjadi berturut-turut ($2/$3) kali",
      "es": "⚠️ El error del mismo tipo [$1] ocurrió consecutivamente ($2/$3) veces",
      "fr": "⚠️ L'erreur du même type [$1] s'est produite consécutivement ($2/$3) fois",
      "pt": "⚠️ Erro do mesmo tipo [$1] ocorreu consecutivamente ($2/$3) vezes",
      "de": "⚠️ Fehler desselben Typs [$1] ist ($2/$3) Mal hintereinander aufgetreten",
      "it": "⚠️ Si è verificato consecutivamente l'errore dello stesso tipo [$1] ($2/$3) volte",
      "ru": "⚠️ Ошибка одного типа [$1] произошла подряд ($2/$3) раз(а)",
      "tr": "⚠️ Aynı tür hata [$1] art arda ($2/$3) kez meydana geldi",
    }
  },
  {
    regex: /🛑 \[熔断机制触发\] 同类型错误 \[(.*?)\] 已连续出现 3 次，为防止系统无限死循环重试，立即停止执行后续渲染操作！/g,
    translations: {
      "zh": "🛑 [熔断机制触发] 同类型错误 [$1] 已连续出现 3 次，为防止系统无限死循环重试，立即停止执行后续渲染操作！",
      "en": "🛑 [Circuit Breaker Tripped] Same error type [$1] occurred 3 times consecutively. Halting rendering operations immediately to prevent infinite retry loops!",
      "ja": "🛑 [サーキットブレーカー発動] 同じ種類のエラー [$1] が3回連続で発生したため、無限ループを防ぐためレンダリング操作を直ちに停止します！",
      "ko": "🛑 [회로 차단기 작동] 동일한 유형의 오류 [$1]가 3회 연속 발생하여 무한 루프 재시도를 방지하기 위해 렌더링 작업을 즉시 중단합니다!",
      "vi": "🛑 [Cơ chế ngắt mạch kích hoạt] Lỗi cùng loại [$1] đã xảy ra 3 lần liên tiếp, dừng ngay thao tác kết xuất để tránh vòng lặp thử lại vô hạn!",
      "th": "🛑 [เบรกเกอร์ทำงาน] เกิดข้อผิดพลาดประเภทเดียวกัน [$1] ติดต่อกัน 3 ครั้งแล้ว หยุดการเรนเดอร์ทันทีเพื่อป้องกันการลองใหม่แบบวนซ้ำไม่รู้จบ!",
      "id": "🛑 [Pemutus Sirkuit Dipicu] Kesalahan jenis yang sama [$1] telah terjadi 3 kali berturut-turut, segera menghentikan operasi perenderan untuk mencegah pengulangan tak terbatas!",
      "es": "🛑 [Disyuntor Activado] El mismo tipo de error [$1] ocurrió 3 veces consecutivas. ¡Deteniendo las operaciones de renderizado inmediatamente para evitar bucles infinitos de reintento!",
      "fr": "🛑 [Disjoncteur Déclenché] Le même type d'erreur [$1] s'est produit 3 fois consécutivement. Arrêt immédiat des opérations de rendu pour éviter les boucles infinies !",
      "pt": "🛑 [Disjuntor Acionado] O mesmo tipo de error [$1] ocorreu 3 vezes consecutivas. Interrompendo as operações de renderização imediatamente para evitar loops infinitos!",
      "de": "🛑 [Schutzschalter ausgelöst] Derselbe Fehlertyp [$1] ist 3 Mal hintereinander aufgetreten. Der Rendering-Vorgang wird sofort gestoppt, um Endlosschleifen zu vermeiden!",
      "it": "🛑 [Interruttore automatico scattato] Lo stesso tipo di errore [$1] si è verificato per 3 volte consecutive. Interruzione immediata del rendering per evitare cicli infiniti!",
      "ru": "🛑 [Сработал автоматический выключатель] Ошибка одного типа [$1] произошла подряд 3 раза. Немедленная остановка операций рендеринга для предотвращения бесконечного цикла!",
      "tr": "🛑 [Devre Kesici Tetiklendi] Aynı hata türü [$1] art arda 3 kez meydana geldi. Sonsuz yeniden deneme döngüsünü önlemek için işleme işlemleri derhal durduruluyor!",
    }
  },
  {
    regex: /🛑 渲染器已触发同类错误 3 次熔断机制并停止，请排查原因修复后重新启动。/g,
    translations: {
      "zh": "🛑 渲染器已触发同类错误 3 次熔断机制并停止，请排查原因修复后重新启动。",
      "en": "🛑 The renderer has stopped due to tripping the 3-consecutive-same-error circuit breaker. Please investigate, fix the issue, and restart.",
      "ja": "🛑 レンダラーは同じエラーが3回連続したためサーキットブレーカーにより停止しました。原因を確認・修正してから再起動してください。",
      "ko": "🛑 동일 오류 3회 발생 회로 차단기가 작동하여 렌더러가 중지되었습니다. 원인을 조사 및 해결한 후 다시 시작하십시오.",
      "vi": "🛑 Trình kết xuất đã dừng do kích hoạt ngắt mạch lỗi 3 lần liên tiếp. Vui lòng kiểm tra, khắc phục sự cố và khởi động lại.",
      "th": "🛑 ตัวเรนเดอร์หยุดทำงานเนื่องจากเบรกเกอร์ตรวจพบข้อผิดพลาดเดิมติดต่อกัน 3 ครั้ง กรุณาตรวจสอบ แก้ไขปัญหา และเริ่มต้นใหม่",
      "id": "🛑 Perender telah berhenti karena memicu pemutus sirkuit 3 kali kesalahan berturut-turut. Silakan periksa, perbaiki masalah, dan mulai ulang.",
      "es": "🛑 El renderizador se ha detenido debido a la activación del disyuntor por 3 errores idénticos consecutivos. Investigue, solucione el problema y reinicie.",
      "fr": "🛑 Le moteur de rendu s'est arrêté après le déclenchement du disjoncteur (3 erreurs identiques consécutives). Veuillez corriger le problème puis redémarrer.",
      "pt": "🛑 O renderizador parou devido ao acionamento do disjuntor por 3 erros consecutivos iguais. Investigue, corrija o problema e reinicie.",
      "de": "🛑 Der Renderer wurde gestoppt, da der Schutzschalter nach 3 identischen Fehlern ausgelöst wurde. Bitte beheben Sie den Fehler und starten Sie neu.",
      "it": "🛑 Il motore di rendering si è arrestato dopo l'intervento dell'interruttore automatico per 3 errori consecutivi. Risolvere il problema e riavviare.",
      "ru": "🛑 Рендерер остановлен из-за срабатывания выключателя при 3 одинаковых ошибках подряд. Устраните проблему и перезапустите.",
      "tr": "🛑 Oluşturucu, 3 ardışık aynı hata devre kesicisinin tetiklenmesi nedeniyle durduruldu. Lütfen sorunu giderin ve yeniden başlatın.",
    }
  },
  {
    regex: /⚠️ 检测到网络连接\/代理上传异常已发生 (\d+) 次，正在进入 10 秒网络恢复冷却等待，稍后继续任务轮询\.\.\./g,
    translations: {
      "zh": "⚠️ 检测到网络连接/代理上传异常已发生 $1 次，正在进入 10 秒网络恢复冷却等待，稍后继续任务轮询...",
      "en": "⚠️ Detected network connection/proxy upload exception ($1 times). Entering 10s cooldown for network recovery before resuming task polling...",
      "ja": "⚠️ ネットワーク接続/プロキシアップロードの例外が $1 回発生しました。タスクポーリングを再開する前に、10秒間のネットワーク回復クールダウンに入ります...",
      "ko": "⚠️ 네트워크 연결/프록시 업로드 예외가 $1회 감지되었습니다. 작업 폴링을 재개하기 전에 10초 동안 네트워크 복구 대기 상태로 들어갑니다...",
      "vi": "⚠️ Đã phát hiện ngoại lệ kết nối mạng/tải lên proxy $1 lần. Đang chờ 10 giây để mạng phục hồi trước khi tiếp tục thăm dò tác vụ...",
      "th": "⚠️ ตรวจพบข้อยกเว้นการเชื่อมต่อเครือข่าย/การอัปโหลดพร็อกซี $1 ครั้ง กำลังเข้าสู่การรอการกู้คืนเครือข่าย 10 วินาทีก่อนดำเนินการตรวจสอบงานต่อไป...",
      "id": "⚠️ Terdeteksi pengecualian koneksi jaringan/unggahan proksi sebanyak $1 kali. Memasuki pendinginan 10 detik untuk pemulihan jaringan sebelum melanjutkan pemungutan tugas...",
      "es": "⚠️ Se detectó una excepción de conexión de red/subida por proxy ($1 veces). Entrando en un tiempo de espera de 10s para la recuperación de red antes de reanudar...",
      "fr": "⚠️ Exception de connexion réseau/téléversement proxy détectée ($1 fois). Période de récupération réseau de 10s avant de reprendre...",
      "pt": "⚠️ Exceção de conexão de rede/upload de proxy detectada ($1 vezes). Entrando em resfriamento de 10s para recuperação de rede antes de retomar...",
      "de": "⚠️ Netzwerkverbindungs-/Proxy-Upload-Ausnahme ($1 Mal) erkannt. 10s Abkühlzeit zur Netzwerkwiederherstellung wird gestartet...",
      "it": "⚠️ Rilevata eccezione di connessione di rete/caricamento proxy ($1 volte). Entrata in pausa di 10s per il recupero della rete prima di riprendere...",
      "ru": "⚠️ Обнаружен сбой подключения к сети/прокси-загрузки ($1 раз). Переход в 10-секундное ожидание восстановления сети перед возобновлением...",
      "tr": "⚠️ Ağ bağlantısı/proxy yükleme istisnası ($1 kez) algılandı. Görev yoklamasına devam etmeden önce 10 saniyelik ağ kurtarma beklemesine giriliyor...",
    }
  },
  {
    regex: /⏳ 上传进度: ([\d.]+)% \(([\d.]+)\/([\d.]+) MB, ([\d.]+) MB\/s\)/g,
    translations: {
      "zh": "⏳ 上传进度: $1% ($2/$3 MB, $4 MB/s)",
      "en": "⏳ Upload progress: $1% ($2/$3 MB, $4 MB/s)",
      "ja": "⏳ アップロード進捗: $1% ($2/$3 MB, $4 MB/s)",
      "ko": "⏳ 업로드 진행률: $1% ($2/$3 MB, $4 MB/s)",
      "vi": "⏳ Tiến độ tải lên: $1% ($2/$3 MB, $4 MB/s)",
      "th": "⏳ ความคืบหน้าการอัปโหลด: $1% ($2/$3 MB, $4 MB/s)",
      "id": "⏳ Kemajuan unggahan: $1% ($2/$3 MB, $4 MB/s)",
      "es": "⏳ Progreso de subida: $1% ($2/$3 MB, $4 MB/s)",
      "fr": "⏳ Progression du téléversement: $1% ($2/$3 MB, $4 MB/s)",
      "pt": "⏳ Progresso do upload: $1% ($2/$3 MB, $4 MB/s)",
      "de": "⏳ Upload-Fortschritt: $1% ($2/$3 MB, $4 MB/s)",
      "it": "⏳ Avanzamento caricamento: $1% ($2/$3 MB, $4 MB/s)",
      "ru": "⏳ Прогресс загрузки: $1% ($2/$3 MB, $4 MB/s)",
      "tr": "⏳ Yükleme ilerlemesi: %$1 ($2/$3 MB, $4 MB/s)",
    }
  },
  {
    regex: /❌ 任务 \[(.*?)\] 执行异常:\s*(.*?)，已自动恢复为待渲染状态/g,
    translations: {
      "zh": "❌ 任务 [$1] 执行异常: $2，已自动恢复为待渲染状态",
      "en": "❌ Task [$1] execution error: $2. Restored status to waiting_render",
      "ja": "❌ タスク [$1] 実行エラー: $2。waiting_render 状態に戻しました",
      "ko": "❌ 작업 [$1] 실행 오류: $2. 대기 상태(waiting_render)로 복원되었습니다",
      "vi": "❌ Tác vụ [$1] lỗi thực thi: $2. Đã khôi phục về trạng thái chờ kết xuất",
      "th": "❌ งาน [$1] เกิดข้อผิดพลาด: $2 กู้คืนสถานะเป็น waiting_render แล้ว",
      "id": "❌ Tugas [$1] kesalahan eksekusi: $2. Status dikembalikan ke waiting_render",
      "es": "❌ Error de ejecución en tarea [$1]: $2. Estado restaurado a waiting_render",
      "fr": "❌ Erreur d'exécution tâche [$1] : $2. Statut restauré à waiting_render",
      "pt": "❌ Erro de execução da tarefa [$1]: $2. Status restaurado para waiting_render",
      "de": "❌ Ausführungsfehler Aufgabe [$1]: $2. Status auf waiting_render zurückgesetzt",
      "it": "❌ Errore esecuzione attività [$1]: $2. Stato ripristinato a waiting_render",
      "ru": "❌ Ошибка выполнения задачи [$1]: $2. Статус возвращен в waiting_render",
      "tr": "❌ Görev [$1] yürütme hatası: $2. Durum waiting_render olarak geri yüklendi",
    }
  },
  {
    regex: /❌ 任务 \[(.*?)\] 执行异常:\s*(.*?)（致命状态 (.*?)，跳过待渲染状态回写）/g,
    translations: {
      "zh": "❌ 任务 [$1] 执行异常: $2（致命状态 $3，跳过待渲染状态回写）",
      "en": "❌ Task [$1] execution error: $2 (Fatal status $3, skipped waiting_render restore)",
      "ja": "❌ タスク [$1] 実行エラー: $2（致命的ステータス $3、waiting_render への書き戻しをスキップしました）",
      "ko": "❌ 작업 [$1] 실행 오류: $2 (치명적 상태 $3, waiting_render 상태 복원 건너뜀)",
      "vi": "❌ Tác vụ [$1] lỗi thực thi: $2 (Trạng thái nghiêm trọng $3, đã bỏ qua khôi phục waiting_render)",
      "th": "❌ งาน [$1] เกิดข้อผิดพลาด: $2 (สถานะร้ายแรง $3 ข้ามการเขียนคืน waiting_render)",
      "id": "❌ Tugas [$1] kesalahan eksekusi: $2 (Status fatal $3, lewati pemulihan waiting_render)",
      "es": "❌ Error en tarea [$1]: $2 (Estado fatal $3, omitiendo restauración de waiting_render)",
      "fr": "❌ Erreur tâche [$1] : $2 (Statut fatal $3, restauration waiting_render ignorée)",
      "pt": "❌ Erro na tarefa [$1]: $2 (Status fatal $3, restauração de waiting_render ignorada)",
      "de": "❌ Fehler Aufgabe [$1]: $2 (Fataler Status $3, Wiederherstellung auf waiting_render übersprungen)",
      "it": "❌ Errore attività [$1]: $2 (Stato irreversibile $3, ripristino waiting_render saltato)",
      "ru": "❌ Ошибка задачи [$1]: $2 (Критичный статус $3, возврат waiting_render пропущен)",
      "tr": "❌ Görev [$1] hatası: $2 (Kritik durum $3, waiting_render geri yüklemesi atlandı)",
    }
  },
  {
    regex: /❌ 任务 \[(.*?)\] 执行异常:\s*(.*?)（尝试恢复待渲染状态失败，请核查服务端状态）/g,
    translations: {
      "zh": "❌ 任务 [$1] 执行异常: $2（尝试恢复待渲染状态失败，请核查服务端状态）",
      "en": "❌ Task [$1] execution error: $2 (Failed to restore waiting_render status; please check server state)",
      "ja": "❌ タスク [$1] 実行エラー: $2（waiting_render への復元に失敗しました。サーバー状態を確認してください）",
      "ko": "❌ 작업 [$1] 실행 오류: $2 (대기 상태 복원 실패, 서버 상태를 확인하세요)",
      "vi": "❌ Tác vụ [$1] lỗi thực thi: $2 (Không thể khôi phục trạng thái waiting_render, vui lòng kiểm tra máy chủ)",
      "th": "❌ งาน [$1] เกิดข้อผิดพลาด: $2 (ไม่สามารถกู้คืนสถานะ waiting_render โปรดตรวจสอบเซิร์ฟเวอร์)",
      "id": "❌ Tugas [$1] kesalahan eksekusi: $2 (Gagal memulihkan status waiting_render, harap periksa server)",
      "es": "❌ Error en tarea [$1]: $2 (Error al restaurar waiting_render; verifique el estado en el servidor)",
      "fr": "❌ Erreur tâche [$1] : $2 (Échec de restauration waiting_render ; vérifiez le serveur)",
      "pt": "❌ Erro na tarefa [$1]: $2 (Falha ao restaurar waiting_render; verifique o servidor)",
      "de": "❌ Fehler Aufgabe [$1]: $2 (Wiederherstellung von waiting_render fehlgeschlagen; Serverstatus prüfen)",
      "it": "❌ Errore attività [$1]: $2 (Ripristino waiting_render non riuscito; verificare lo stato sul server)",
      "ru": "❌ Ошибка задачи [$1]: $2 (Не удалось восстановить waiting_render; проверьте сервер)",
      "tr": "❌ Görev [$1] hatası: $2 (waiting_render durumu geri yüklenemedi; sunucuyu kontrol edin)",
    }
  },
  {
    regex: /更新任务状态\((.*?)\)失败:\s*(.*)/g,
    translations: {
      "zh": "更新任务状态($1)失败: $2",
      "en": "Failed to update task status ($1): $2",
      "ja": "タスクステータス ($1) の更新に失敗しました: $2",
      "ko": "작업 상태 ($1) 업데이트 실패: $2",
      "vi": "Cập nhật trạng thái tác vụ ($1) thất bại: $2",
      "th": "อัปเดตสถานะงาน ($1) ล้มเหลว: $2",
      "id": "Gagal memperbarui status tugas ($1): $2",
      "es": "Error al actualizar estado de tarea ($1): $2",
      "fr": "Échec de mise à jour du statut ($1) : $2",
      "pt": "Falha ao atualizar status da tarefa ($1): $2",
      "de": "Aktualisierung des Aufgabenstatus ($1) fehlgeschlagen: $2",
      "it": "Aggiornamento stato attività ($1) non riuscito: $2",
      "ru": "Ошибка обновления статуса задачи ($1): $2",
      "tr": "Görev durumu ($1) güncellenemedi: $2",
    }
  },
  {
    regex: /☁️\s*正在上传中文视频\.\.\./g,
    translations: {
      "zh": "☁️ 正在上传中文视频...",
      "en": "☁️ Uploading Chinese video...",
      "ja": "☁️ 中国語動画をアップロード中...",
      "ko": "☁️ 중국어 동영상 업로드 중...",
      "vi": "☁️ Đang tải lên video tiếng Trung...",
      "th": "☁️ กำลังอัปโหลดวิดีโอภาษาจีน...",
      "id": "☁️ Mengunggah video Mandarin...",
      "es": "☁️ Subiendo video en chino...",
      "fr": "☁️ Téléversement de la vidéo en chinois...",
      "pt": "☁️ Enviando vídeo em chinês...",
      "de": "☁️ Lade chinesisches Video hoch...",
      "it": "☁️ Caricamento video in cinese...",
      "ru": "☁️ Загрузка китайского видео...",
      "tr": "☁️ Çince video yükleniyor...",
    }
  },
  {
    regex: /☁️\s*正在上传英文视频\.\.\./g,
    translations: {
      "zh": "☁️ 正在上传英文视频...",
      "en": "☁️ Uploading English video...",
      "ja": "☁️ 英語動画をアップロード中...",
      "ko": "☁️ 영어 동영상 업로드 중...",
      "vi": "☁️ Đang tải lên video tiếng Anh...",
      "th": "☁️ กำลังอัปโหลดวิดีโอภาษาอังกฤษ...",
      "id": "☁️ Mengunggah video Bahasa Inggris...",
      "es": "☁️ Subiendo video en inglés...",
      "fr": "☁️ Téléversement de la vidéo en anglais...",
      "pt": "☁️ Enviando vídeo em inglês...",
      "de": "☁️ Lade englisches Video hoch...",
      "it": "☁️ Caricamento video in inglese...",
      "ru": "☁️ Загрузка английского видео...",
      "tr": "☁️ İngilizce video yükleniyor...",
    }
  },
  {
    regex: /✅\s*中文视频上传成功:\s*(.*)/g,
    translations: {
      "zh": "✅ 中文视频上传成功: $1",
      "en": "✅ Chinese video uploaded successfully: $1",
      "ja": "✅ 中国語動画アップロード成功: $1",
      "ko": "✅ 중국어 동영상 업로드 성공: $1",
      "vi": "✅ Tải lên video tiếng Trung thành công: $1",
      "th": "✅ อัปโหลดวิดีโอภาษาจีนสำเร็จ: $1",
      "id": "✅ Video Mandarin berhasil diunggah: $1",
      "es": "✅ Video en chino subido con éxito: $1",
      "fr": "✅ Vidéo chinoise téléversée avec succès : $1",
      "pt": "✅ Vídeo em chinês enviado com sucesso: $1",
      "de": "✅ Chinesisches Video erfolgreich hochgeladen: $1",
      "it": "✅ Video in cinese caricato con successo: $1",
      "ru": "✅ Китайское видео успешно загружено: $1",
      "tr": "✅ Çince video başarıyla yüklendi: $1",
    }
  },
  {
    regex: /✅\s*英文视频上传成功:\s*(.*)/g,
    translations: {
      "zh": "✅ 英文视频上传成功: $1",
      "en": "✅ English video uploaded successfully: $1",
      "ja": "✅ 英語動画アップロード成功: $1",
      "ko": "✅ 영어 동영상 업로드 성공: $1",
      "vi": "✅ Tải lên video tiếng Anh thành công: $1",
      "th": "✅ อัปโหลดวิดีโอภาษาอังกฤษสำเร็จ: $1",
      "id": "✅ Video Bahasa Inggris berhasil diunggah: $1",
      "es": "✅ Video en inglés subido con éxito: $1",
      "fr": "✅ Vidéo anglaise téléversée avec succès : $1",
      "pt": "✅ Vídeo em inglês enviado com sucesso: $1",
      "de": "✅ Englisches Video erfolgreich hochgeladen: $1",
      "it": "✅ Video in inglese caricato con successo: $1",
      "ru": "✅ Английское видео успешно загружено: $1",
      "tr": "✅ İngilizce video başarıyla yüklendi: $1",
    }
  },
  {
    regex: /\[1\/2\]\s*正在渲染中文视频 \((.*?)\)\.\.\./g,
    translations: {
      "zh": "[1/2] 正在渲染中文视频 ($1)...",
      "en": "[1/2] Rendering Chinese video ($1)...",
      "ja": "[1/2] 中国語動画をレンダリング中 ($1)...",
      "ko": "[1/2] 중국어 동영상 렌더링 중 ($1)...",
      "vi": "[1/2] Đang kết xuất video tiếng Trung ($1)...",
      "th": "[1/2] กำลังเรนเดอร์วิดีโอภาษาจีน ($1)...",
      "id": "[1/2] Merender video Mandarin ($1)...",
      "es": "[1/2] Renderizando video en chino ($1)...",
      "fr": "[1/2] Rendu de la vidéo chinoise ($1)...",
      "pt": "[1/2] Renderizando vídeo em chinês ($1)...",
      "de": "[1/2] Chinesisches Video wird gerendert ($1)...",
      "it": "[1/2] Rendering video in cinese ($1)...",
      "ru": "[1/2] Рендеринг китайского видео ($1)...",
      "tr": "[1/2] Çince video işleniyor ($1)...",
    }
  },
  {
    regex: /\[2\/2\]\s*正在渲染英文视频 \((.*?)\)\.\.\./g,
    translations: {
      "zh": "[2/2] 正在渲染英文视频 ($1)...",
      "en": "[2/2] Rendering English video ($1)...",
      "ja": "[2/2] 英語動画をレンダリング中 ($1)...",
      "ko": "[2/2] 영어 동영상 렌더링 중 ($1)...",
      "vi": "[2/2] Đang kết xuất video tiếng Anh ($1)...",
      "th": "[2/2] กำลังเรนเดอร์วิดีโอภาษาอังกฤษ ($1)...",
      "id": "[2/2] Merender video Bahasa Inggris ($1)...",
      "es": "[2/2] Renderizando video en inglés ($1)...",
      "fr": "[2/2] Rendu de la vidéo anglaise ($1)...",
      "pt": "[2/2] Renderizando vídeo em inglês ($1)...",
      "de": "[2/2] Englisches Video wird gerendert ($1)...",
      "it": "[2/2] Rendering video in inglese ($1)...",
      "ru": "[2/2] Рендеринг английского видео ($1)...",
      "tr": "[2/2] İngilizce video işleniyor ($1)...",
    }
  },
  {
    regex: /✅\s*中文视频渲染完成:\s*(.*)/g,
    translations: {
      "zh": "✅ 中文视频渲染完成: $1",
      "en": "✅ Chinese video rendered: $1",
      "ja": "✅ 中国語動画レンダリング完了: $1",
      "ko": "✅ 중국어 동영상 렌더링 완료: $1",
      "vi": "✅ Hoàn tất kết xuất video tiếng Trung: $1",
      "th": "✅ เรนเดอร์วิดีโอภาษาจีนเสร็จสมบูรณ์: $1",
      "id": "✅ Video Mandarin selesai dirender: $1",
      "es": "✅ Video en chino renderizado: $1",
      "fr": "✅ Vidéo chinoise rendue : $1",
      "pt": "✅ Vídeo em chinês renderizado: $1",
      "de": "✅ Chinesisches Video gerendert: $1",
      "it": "✅ Video in cinese renderizzato: $1",
      "ru": "✅ Китайское видео отрендерено: $1",
      "tr": "✅ Çince video işlendi: $1",
    }
  },
  {
    regex: /✅\s*英文视频渲染完成:\s*(.*)/g,
    translations: {
      "zh": "✅ 英文视频渲染完成: $1",
      "en": "✅ English video rendered: $1",
      "ja": "✅ 英語動画レンダリング完了: $1",
      "ko": "✅ 영어 동영상 렌더링 완료: $1",
      "vi": "✅ Hoàn tất kết xuất video tiếng Anh: $1",
      "th": "✅ เรนเดอร์วิดีโอภาษาอังกฤษเสร็จสมบูรณ์: $1",
      "id": "✅ Video Bahasa Inggris selesai dirender: $1",
      "es": "✅ Video en inglés renderizado: $1",
      "fr": "✅ Vidéo anglaise rendue : $1",
      "pt": "✅ Vídeo em inglês renderizado: $1",
      "de": "✅ Englisches Video gerendert: $1",
      "it": "✅ Video in inglese renderizzato: $1",
      "ru": "✅ Английское видео отрендерено: $1",
      "tr": "✅ İngilizce video işlendi: $1",
    }
  },
  {
    regex: /🎬\s*\[(微积分 FRQ|微积分 MCQ)\]\s*开始渲染任务:\s*\[(.*?)\]\s*(.*)/g,
    translations: {
      "zh": "🎬 [$1] 开始渲染任务: [$2] $3",
      "en": "🎬 [$1] Starting render task: [$2] $3",
      "ja": "🎬 [$1] レンダリングタスクを開始: [$2] $3",
      "ko": "🎬 [$1] 렌더링 작업 시작: [$2] $3",
      "vi": "🎬 [$1] Bắt đầu tác vụ kết xuất: [$2] $3",
      "th": "🎬 [$1] เริ่มงานเรนเดอร์: [$2] $3",
      "id": "🎬 [$1] Memulai tugas render: [$2] $3",
      "es": "🎬 [$1] Iniciando tarea de renderizado: [$2] $3",
      "fr": "🎬 [$1] Démarrage de la tâche de rendu : [$2] $3",
      "pt": "🎬 [$1] Iniciando tarefa de renderização: [$2] $3",
      "de": "🎬 [$1] Starte Render-Aufgabe: [$2] $3",
      "it": "🎬 [$1] Avvio attività di rendering: [$2] $3",
      "ru": "🎬 [$1] Запуск задачи рендеринга: [$2] $3",
      "tr": "🎬 [$1] İşleme görevi başlatılıyor: [$2] $3",
    }
  },
  {
    regex: /📂\s*本地输出目录:\s*(.*)/g,
    translations: {
      "zh": "📂 本地输出目录: $1",
      "en": "📂 Local output directory: $1",
      "ja": "📂 ローカル出力ディレクトリ: $1",
      "ko": "📂 로컬 출력 디렉터리: $1",
      "vi": "📂 Thư mục xuất cục bộ: $1",
      "th": "📂 ไดเรกทอรีเอาต์พุตในเครื่อง: $1",
      "id": "📂 Direktori output lokal: $1",
      "es": "📂 Directorio de salida local: $1",
      "fr": "📂 Répertoire de sortie local : $1",
      "pt": "📂 Diretório de saída local: $1",
      "de": "📂 Lokales Ausgabeverzeichnis: $1",
      "it": "📂 Directory di output locale: $1",
      "ru": "📂 Локальный каталог вывода: $1",
      "tr": "📂 Yerel çıktı dizini: $1",
    }
  },
  {
    regex: /📥\s*已从云端同步最新微积分 FRQ 剧本与时间戳数据 \(summary\.json\)/g,
    translations: {
      "zh": "📥 已从云端同步最新微积分 FRQ 剧本与时间戳数据 (summary.json)",
      "en": "📥 Synced latest AP Calculus FRQ script and timestamps from cloud (summary.json)",
      "ja": "📥 クラウドから最新の AP 微積分 FRQ スクリプトとタイムスタンプを同期しました (summary.json)",
      "ko": "📥 클라우드에서 최신 AP 미적분 FRQ 스크립트 및 타임스탬프 동기화 완료 (summary.json)",
      "vi": "📥 Đã đồng bộ kịch bản & dấu thời gian AP Calculus FRQ mới nhất từ đám mây (summary.json)",
      "th": "📥 ซิงค์สคริปต์และไทม์แสตมป์ AP Calculus FRQ ล่าสุดจากคลาวด์แล้ว (summary.json)",
      "id": "📥 Menyinkronkan skrip & stempel waktu AP Calculus FRQ terbaru dari cloud (summary.json)",
      "es": "📥 Guion y marcas de tiempo de AP Calculus FRQ sincronizados desde la nube (summary.json)",
      "fr": "📥 Script et horodatages AP Calculus FRQ synchronisés depuis le cloud (summary.json)",
      "pt": "📥 Roteiro e carimbos de tempo do AP Calculus FRQ sincronizados da nuvem (summary.json)",
      "de": "📥 Aktuelles AP Calculus FRQ-Skript und Zeitstempel aus der Cloud synchronisiert (summary.json)",
      "it": "📥 Script e timestamp AP Calculus FRQ sincronizzati dal cloud (summary.json)",
      "ru": "📥 Сценарий и таймкоды AP Calculus FRQ синхронизированы из облака (summary.json)",
      "tr": "📥 En güncel AP Calculus FRQ senaryosu ve zaman damgaları buluttan senkronize edildi (summary.json)",
    }
  },
  {
    regex: /📥\s*已从云端同步最新微积分 FRQ 原始数据 \(original\.json\)/g,
    translations: {
      "zh": "📥 已从云端同步最新微积分 FRQ 原始数据 (original.json)",
      "en": "📥 Synced latest AP Calculus FRQ raw data from cloud (original.json)",
      "ja": "📥 クラウドから最新の AP 微積分 FRQ 元データを同期しました (original.json)",
      "ko": "📥 클라우드에서 최신 AP 미적분 FRQ 원본 데이터 동기화 완료 (original.json)",
      "vi": "📥 Đã đồng bộ dữ liệu gốc AP Calculus FRQ mới nhất từ đám mây (original.json)",
      "th": "📥 ซิงค์ข้อมูลดิบ AP Calculus FRQ ล่าสุดจากคลาวด์แล้ว (original.json)",
      "id": "📥 Menyinkronkan data mentah AP Calculus FRQ terbaru dari cloud (original.json)",
      "es": "📥 Datos sin procesar de AP Calculus FRQ sincronizados desde la nube (original.json)",
      "fr": "📥 Données brutes AP Calculus FRQ synchronisées depuis le cloud (original.json)",
      "pt": "📥 Dados brutos do AP Calculus FRQ sincronizados da nuvem (original.json)",
      "de": "📥 Aktuelle AP Calculus FRQ-Rohdaten aus der Cloud synchronisiert (original.json)",
      "it": "📥 Dati grezzi AP Calculus FRQ sincronizzati dal cloud (original.json)",
      "ru": "📥 Исходные данные AP Calculus FRQ синхронизированы из облака (original.json)",
      "tr": "📥 En güncel AP Calculus FRQ ham verileri buluttan senkronize edildi (original.json)",
    }
  },
  {
    regex: /📥\s*已从云端同步最新微积分剧本与时间戳数据 \(summary\.json\)/g,
    translations: {
      "zh": "📥 已从云端同步最新微积分剧本与时间戳数据 (summary.json)",
      "en": "📥 Synced latest AP Calculus MCQ script and timestamps from cloud (summary.json)",
      "ja": "📥 クラウドから最新の AP 微積分 MCQ スクリプトとタイムスタンプを同期しました (summary.json)",
      "ko": "📥 클라우드에서 최신 AP 미적분 MCQ 스크립트 및 타임스탬프 동기화 완료 (summary.json)",
      "vi": "📥 Đã đồng bộ kịch bản & dấu thời gian AP Calculus MCQ mới nhất từ đám mây (summary.json)",
      "th": "📥 ซิงค์สคริปต์และไทม์แสตมป์ AP Calculus MCQ ล่าสุดจากคลาวด์แล้ว (summary.json)",
      "id": "📥 Menyinkronkan skrip & stempel waktu AP Calculus MCQ terbaru dari cloud (summary.json)",
      "es": "📥 Guion y marcas de tiempo de AP Calculus MCQ sincronizados desde la nube (summary.json)",
      "fr": "📥 Script et horodatages AP Calculus MCQ synchronisés depuis le cloud (summary.json)",
      "pt": "📥 Roteiro e carimbos de tempo do AP Calculus MCQ sincronizados da nuvem (summary.json)",
      "de": "📥 Aktuelles AP Calculus MCQ-Skript und Zeitstempel aus der Cloud synchronisiert (summary.json)",
      "it": "📥 Script e timestamp AP Calculus MCQ sincronizzati dal cloud (summary.json)",
      "ru": "📥 Сценарий и таймкоды AP Calculus MCQ синхронизированы из облака (summary.json)",
      "tr": "📥 En güncel AP Calculus MCQ senaryosu ve zaman damgaları buluttan senkronize edildi (summary.json)",
    }
  },
  {
    regex: /⏩\s*跳过云端上传 \(--skip-upload\)/g,
    translations: {
      "zh": "⏩ 跳过云端上传 (--skip-upload)",
      "en": "⏩ Skipping cloud upload (--skip-upload)",
      "ja": "⏩ クラウドアップロードをスキップ (--skip-upload)",
      "ko": "⏩ 클라우드 업로드 건너뛰기 (--skip-upload)",
      "vi": "⏩ Bỏ qua tải lên đám mây (--skip-upload)",
      "th": "⏩ ข้ามการอัปโหลดขึ้นคลาวด์ (--skip-upload)",
      "id": "⏩ Melewati unggahan cloud (--skip-upload)",
      "es": "⏩ Omitiendo subida a la nube (--skip-upload)",
      "fr": "⏩ Téléversement cloud ignoré (--skip-upload)",
      "pt": "⏩ Ignorando upload na nuvem (--skip-upload)",
      "de": "⏩ Cloud-Upload übersprungen (--skip-upload)",
      "it": "⏩ Caricamento cloud saltato (--skip-upload)",
      "ru": "⏩ Пропуск загрузки в облако (--skip-upload)",
      "tr": "⏩ Bulut yüklemesi atlanıyor (--skip-upload)",
    }
  },
  {
    regex: /📝\s*正在更新微积分(?:\s*FRQ)?\s*视频任务状态为已完成\s*\(video_finished\)\.\.\./g,
    translations: {
      "zh": "📝 正在更新微积分视频任务状态为已完成 (video_finished)...",
      "en": "📝 Updating AP Calculus video task status to completed (video_finished)...",
      "ja": "📝 AP 微積分動画タスクのステータスを完了 (video_finished) に更新中...",
      "ko": "📝 AP 미적분 비디오 작업 상태를 완료 (video_finished)로 업데이트 중...",
      "vi": "📝 Đang cập nhật trạng thái tác vụ video AP Calculus thành hoàn thành (video_finished)...",
      "th": "📝 กำลังอัปเดตสถานะงานวิดีโอ AP Calculus เป็นเสร็จสมบูรณ์ (video_finished)...",
      "id": "📝 Memperbarui status tugas video AP Calculus ke selesai (video_finished)...",
      "es": "📝 Actualizando estado de tarea de AP Calculus a completado (video_finished)...",
      "fr": "📝 Mise à jour du statut de la tâche AP Calculus vers terminé (video_finished)...",
      "pt": "📝 Atualizando status da tarefa AP Calculus para concluído (video_finished)...",
      "de": "📝 Aktualisiere AP Calculus Aufgabenstatus auf abgeschlossen (video_finished)...",
      "it": "📝 Aggiornamento stato attività AP Calculus a completato (video_finished)...",
      "ru": "📝 Обновление статуса задачи AP Calculus на завершено (video_finished)...",
      "tr": "📝 AP Calculus video görevi durumu tamamlandı (video_finished) olarak güncelleniyor...",
    }
  },
  {
    regex: /🎉\s*\[(.*?)\]\s*任务 \[(.*?)\] 全部渲染与上传完成!/g,
    translations: {
      "zh": "🎉 [$1] 任务 [$2] 全部渲染与上传完成!",
      "en": "🎉 [$1] Task [$2] all renders and uploads completed!",
      "ja": "🎉 [$1] タスク [$2] すべてのレンダリングとアップロードが完了しました!",
      "ko": "🎉 [$1] 작업 [$2] 모든 렌더링 및 업로드 완료!",
      "vi": "🎉 [$1] Tác vụ [$2] đã hoàn tất toàn bộ kết xuất & tải lên!",
      "th": "🎉 [$1] งาน [$2] เรนเดอร์และอัปโหลดทั้งหมดเสร็จสมบูรณ์!",
      "id": "🎉 [$1] Tugas [$2] semua render dan unggahan selesai!",
      "es": "🎉 [$1] ¡Tarea [$2] renderizada y subida por completo!",
      "fr": "🎉 [$1] Tâche [$2] entièrement rendue et téléversée !",
      "pt": "🎉 [$1] Tarefa [$2] concluída com sucesso!",
      "de": "🎉 [$1] Aufgabe [$2] vollständig gerendert und hochgeladen!",
      "it": "🎉 [$1] Attività [$2] rendering e caricamento completati!",
      "ru": "🎉 [$1] Задача [$2] полностью отрендерена и загружена!",
      "tr": "🎉 [$1] Görev [$2] tüm işleme ve yüklemeler tamamlandı!",
    }
  },
  {
    regex: /⚠️\s*\[(.*?)\]\s*任务 \[(.*?)\] 视频已生成，但更新服务端状态失败/g,
    translations: {
      "zh": "⚠️ [$1] 任务 [$2] 视频已生成，但更新服务端状态失败",
      "en": "⚠️ [$1] Task [$2] video generated, but failed to update server status",
      "ja": "⚠️ [$1] タスク [$2] 動画は生成されましたが、サーバー状態の更新に失敗しました",
      "ko": "⚠️ [$1] 작업 [$2] 비디오가 생성되었으나 서버 상태 업데이트에 실패했습니다",
      "vi": "⚠️ [$1] Tác vụ [$2] đã tạo video nhưng cập nhật trạng thái máy chủ thất bại",
      "th": "⚠️ [$1] งาน [$2] สร้างวิดีโอแล้วแต่อัปเดตสถานะเซิร์ฟเวอร์ล้มเหลว",
      "id": "⚠️ [$1] Tugas [$2] video dibuat, namun gagal memperbarui status server",
      "es": "⚠️ [$1] Video de tarea [$2] generado, pero falló la actualización de estado en el servidor",
      "fr": "⚠️ [$1] Vidéo de tâche [$2] générée, mais échec de mise à jour du statut serveur",
      "pt": "⚠️ [$1] Vídeo da tarefa [$2] gerado, mas falha ao atualizar status no servidor",
      "de": "⚠️ [$1] Video für Aufgabe [$2] erstellt, aber Serverstatus-Update fehlgeschlagen",
      "it": "⚠️ [$1] Video attività [$2] generato, ma aggiornamento stato server non riuscito",
      "ru": "⚠️ [$1] Видео для задачи [$2] создано, но обновить статус на сервере не удалось",
      "tr": "⚠️ [$1] Görev [$2] videosu oluşturuldu ancak sunucu durumu güncellenemedi",
    }
  },
  {
    regex: /⏳ 渲染调度服务端连接正常，当前队列中没有待渲染视频任务，静默等待中\.\.\./g,
    translations: {
      "zh": "⏳ 渲染调度服务端连接正常，当前队列中没有待渲染视频任务，静默等待中...",
      "en": "⏳ Scheduler server connected; no pending render tasks in queue, waiting quietly...",
      "ja": "⏳ スケジューラー接続正常。待機中の動画タスクはありません。静かに待機中...",
      "ko": "⏳ 스케줄러 서버 연결 정상, 대기 중인 작업 없음. 대기 중...",
      "vi": "⏳ Đã kết nối máy chủ điều phối; không có tác vụ chờ, đang âm thầm chờ...",
      "th": "⏳ เชื่อมต่อเซิร์ฟเวอร์จัดคิวปกติ ไม่มีงานที่รอดำเนินการ กำลังรอ...",
      "id": "⏳ Server penjadwal terhubung normal; belum ada tugas render dalam antrean, menunggu...",
      "es": "⏳ Servidor de programación conectado; no hay tareas pendientes en la cola, esperando...",
      "fr": "⏳ Serveur planificateur connecté ; aucune tâche en attente, en attente...",
      "pt": "⏳ Servidor agendador conectado; sem tarefas pendentes na fila, aguardando...",
      "de": "⏳ Planer-Server verbunden; keine ausstehenden Aufgaben in der Warteschlange, warte...",
      "it": "⏳ Server scheduler connesso; nessuna attività in coda, in attesa...",
      "ru": "⏳ Сервер планировщика подключен; очередь пуста, ожидание...",
      "tr": "⏳ Zamanlayıcı sunucu bağlantısı normal; kuyrukta bekleyen görev yok, bekleniyor...",
    }
  },
  {
    regex: /⚡\s*检测到已有\s*\[(.*?)\]\s*Remotion\s*渲染核心缓存\s*\((.*?)\):\s*(.*?)，直接复用免打包/g,
    translations: {
      "zh": "⚡ 检测到已有 [$1] Remotion 渲染核心缓存 ($2): $3，直接复用免打包",
      "en": "⚡ Found existing [$1] Remotion bundle cache ($2): $3, reusing directly",
      "ja": "⚡ 既存の [$1] Remotion レンダーキャッシュ ($2) を検出: $3（再バンドル不要で再利用）",
      "ko": "⚡ 기존 [$1] Remotion 렌더 캐시 ($2) 감지됨: $3 (번들링 생략 후 재사용)",
      "vi": "⚡ Đã tìm thấy bộ nhớ đệm Remotion [$1] ($2): $3, dùng lại trực tiếp",
      "th": "⚡ พบแคชแกนเรนเดอร์ [$1] Remotion ($2): $3 นำมาใช้ซ้ำทันที",
      "id": "⚡ Cache inti render [$1] Remotion ditemukan ($2): $3, digunakan langsung",
      "es": "⚡ Caché Remotion [$1] detectada ($2): $3, reutilizando directamente",
      "fr": "⚡ Cache Remotion [$1] détecté ($2) : $3, réutilisation directe",
      "pt": "⚡ Cache Remotion [$1] encontrado ($2): $3, reutilizando diretamente",
      "de": "⚡ Vorhandener [$1] Remotion-Cache ($2) gefunden: $3, direkte Wiederverwendung",
      "it": "⚡ Rilevata cache Remotion [$1] ($2): $3, riutilizzo diretto",
      "ru": "⚡ Обнаружен кэш Remotion [$1] ($2): $3, прямое переиспользование",
      "tr": "⚡ Mevcut [$1] Remotion önbelleği ($2) bulundu: $3, doğrudan kullanılıyor",
    }
  },
  {
    regex: /🧹\s*检测到\s*\[(.*?)\]\s*Remotion\s*缓存版本过期或不完整，自动清理并刷新:\s*(.*)/g,
    translations: {
      "zh": "🧹 检测到 [$1] Remotion 缓存版本过期或不完整，自动清理并刷新: $2",
      "en": "🧹 Detected stale or incomplete [$1] Remotion cache, cleaning and refreshing: $2",
      "ja": "🧹 [$1] Remotion キャッシュの期限切れ/不完全を検出、クリーンアップして更新中: $2",
      "ko": "🧹 [$1] Remotion 캐시가 만료되었거나 불완전하여 정리 및 새로고침 중: $2",
      "vi": "🧹 Phát hiện cache Remotion [$1] cũ hoặc thiếu, đang dọn dẹp và làm mới: $2",
      "th": "🧹 พบแคช [$1] Remotion ล้าสมัยหรือเสียหาย กำลังล้างและรีเฟรช: $2",
      "id": "🧹 Cache Remotion [$1] kedaluwarsa/tidak lengkap, membersihkan dan menyegarkan: $2",
      "es": "🧹 Caché Remotion [$1] obsoleta o incompleta, limpiando y actualizando: $2",
      "fr": "🧹 Cache Remotion [$1] obsolète ou incomplet, nettoyage et rafraîchissement : $2",
      "pt": "🧹 Cache Remotion [$1] desatualizado ou incompleto, limpando e atualizando: $2",
      "de": "🧹 Veralteter/unvollständiger [$1] Remotion-Cache erkannt, bereinige: $2",
      "it": "🧹 Rilevata cache Remotion [$1] obsoleta/incompleta, pulizia e aggiornamento: $2",
      "ru": "🧹 Кэш Remotion [$1] устарел или поврежден, очистка и обновление: $2",
      "tr": "🧹 Eski veya eksik [$1] Remotion önbelleği algılandı, temizlenip yenileniyor: $2",
    }
  },
  {
    regex: /📡\s*正在建立\s*\[(.*?)\]\s*SSE\s*实时任务下发长连接:\s*(.*)/g,
    translations: {
      "zh": "📡 正在建立 [$1] SSE 实时任务下发长连接: $2",
      "en": "📡 Establishing [$1] SSE real-time task connection: $2",
      "ja": "📡 [$1] SSE リアルタイムタスク接続を確立中: $2",
      "ko": "📡 [$1] SSE 실시간 작업 연결 수립 중: $2",
      "vi": "📡 Đang thiết lập kết nối SSE thời gian thực [$1]: $2",
      "th": "📡 กำลังเชื่อมต่อ SSE แบบเรียลไทม์ [$1]: $2",
      "id": "📡 Membangun koneksi SSE real-time [$1]: $2",
      "es": "📡 Estableciendo conexión SSE en tiempo real [$1]: $2",
      "fr": "📡 Établissement de la connexion SSE temps réel [$1] : $2",
      "pt": "📡 Estabelecendo conexão SSE em tempo real [$1]: $2",
      "de": "📡 Stelle [$1] SSE-Echtzeitverbindung her: $2",
      "it": "📡 Creazione connessione SSE in tempo reale [$1]: $2",
      "ru": "📡 Установка SSE-соединения реального времени [$1]: $2",
      "tr": "📡 [$1] SSE gerçek zamanlı görev bağlantısı kuruluyor: $2",
    }
  },
  {
    regex: /⚡\s*\[(.*?)\]\s*SSE\s*任务长连接已打通！已进入「即时事件下发」监听状态。/g,
    translations: {
      "zh": "⚡ [$1] SSE 任务长连接已打通！已进入「即时事件下发」监听状态。",
      "en": "⚡ [$1] SSE connection established! Listening for instant events.",
      "ja": "⚡ [$1] SSE 接続が確立されました！即時イベント待機状態です。",
      "ko": "⚡ [$1] SSE 연결 완료! 실시간 이벤트 대기 상태로 진입했습니다.",
      "vi": "⚡ [$1] Kết nối SSE đã thông suốt! Đang lắng nghe sự kiện tức thì.",
      "th": "⚡ [$1] เชื่อมต่อ SSE สำเร็จ! กำลังรอรับเหตุการณ์แบบทันที",
      "id": "⚡ [$1] Koneksi SSE berhasil! Mendengarkan acara instan.",
      "es": "⚡ [$1] ¡Conexión SSE establecida! Escuchando eventos instantáneos.",
      "fr": "⚡ [$1] Connexion SSE établie ! À l'écoute des événements instantanés.",
      "pt": "⚡ [$1] Conexão SSE estabelecida! Aguardando eventos instantâneos.",
      "de": "⚡ [$1] SSE-Verbindung hergestellt! Lausche auf Sofort-Ereignisse.",
      "it": "⚡ [$1] Connessione SSE stabilita! In ascolto di eventi istantanei.",
      "ru": "⚡ [$1] SSE-соединение установлено! Ожидание мгновенных событий.",
      "tr": "⚡ [$1] SSE bağlantısı kuruldu! Anlık olaylar dinleniyor.",
    }
  },
  {
    regex: /🔔\s*\[(.*?)\s*SSE\s*抢单成功\]\s*成功锁定待渲染任务:\s*\[(.*?)\]\s*(.*)/g,
    translations: {
      "zh": "🔔 [$1 SSE 抢单成功] 成功锁定待渲染任务: [$2] $3",
      "en": "🔔 [$1 SSE Claimed] Locked pending render task: [$2] $3",
      "ja": "🔔 [$1 SSE 取得成功] レンダリング待ちタスクを確保: [$2] $3",
      "ko": "🔔 [$1 SSE 작업 확보] 렌더링 대기 작업 잠금 완료: [$2] $3",
      "vi": "🔔 [$1 SSE Nhận thành công] Đã khóa tác vụ chờ kết xuất: [$2] $3",
      "th": "🔔 [$1 SSE รับงานสำเร็จ] ล็อกงานเรนเดอร์ที่รอแล้ว: [$2] $3",
      "id": "🔔 [$1 SSE Diklaim] Mengunci tugas render tertunda: [$2] $3",
      "es": "🔔 [$1 SSE Reclamado] Tarea de renderizado bloqueada: [$2] $3",
      "fr": "🔔 [$1 SSE Réclamé] Tâche de rendu verrouillée : [$2] $3",
      "pt": "🔔 [$1 SSE Reivindicado] Tarefa de renderização bloqueada: [$2] $3",
      "de": "🔔 [$1 SSE Übernommen] Render-Aufgabe reserviert: [$2] $3",
      "it": "🔔 [$1 SSE Acquisito] Attività di rendering bloccata: [$2] $3",
      "ru": "🔔 [$1 SSE Захвачено] Задача на рендеринг заблокирована: [$2] $3",
      "tr": "🔔 [$1 SSE Alındı] Bekleyen işleme görevi kilitlendi: [$2] $3",
    }
  },
  {
    regex: /🔔\s*\[(.*?)\s*SSE\s*消息触发\]\s*任务已被其他\s*Worker\s*提前锁定或非当前用户任务，跳过/g,
    translations: {
      "zh": "🔔 [$1 SSE 消息触发] 任务已被其他 Worker 提前锁定或非当前用户任务，跳过",
      "en": "🔔 [$1 SSE Triggered] Task already claimed by another worker or belongs to another user, skipping",
      "ja": "🔔 [$1 SSE トリガー] タスクは他のワーカーに取得済みまたは別ユーザーのためスキップ",
      "ko": "🔔 [$1 SSE 트리거] 다른 워커가 먼저 선점했거나 다른 사용자의 작업이므로 건너뜁니다",
      "vi": "🔔 [$1 SSE Kích hoạt] Tác vụ đã bị Worker khác nhận hoặc không thuộc người dùng hiện tại, bỏ qua",
      "th": "🔔 [$1 SSE ทริกเกอร์] งานถูกล็อกโดย Worker อื่นแล้วหรือเป็นของใช้อื่น ข้าม",
      "id": "🔔 [$1 SSE Pemicu] Tugas sudah diambil worker lain atau milik pengguna lain, lewati",
      "es": "🔔 [$1 SSE Activado] Tarea ya tomada por otro worker o de otro usuario, omitiendo",
      "fr": "🔔 [$1 SSE Déclenché] Tâche déjà prise par un autre worker ou un autre utilisateur, ignorée",
      "pt": "🔔 [$1 SSE Acionado] Tarefa já obtida por outro worker ou de outro usuário, ignorando",
      "de": "🔔 [$1 SSE Ausgelöst] Aufgabe bereits vergeben oder gehört anderem Benutzer, übersprungen",
      "it": "🔔 [$1 SSE Attivato] Attività già acquisita da un altro worker o di un altro utente, salto",
      "ru": "🔔 [$1 SSE Триггер] Задача уже занята другим воркером или принадлежит другому пользователю, пропуск",
      "tr": "🔔 [$1 SSE Tetiklendi] Görev başka bir worker tarafından alınmış veya başka kullanıcıya ait, atlanıyor",
    }
  },
  {
    regex: /📡\s*服务端确认\s*\[(.*?)\]\s*长连接就绪\s*\(SSE Ready\)/g,
    translations: {
      "zh": "📡 服务端确认 [$1] 长连接就绪 (SSE Ready)",
      "en": "📡 Server confirmed [$1] connection ready (SSE Ready)",
      "ja": "📡 サーバーが [$1] 接続準備完了を確認 (SSE Ready)",
      "ko": "📡 서버 [$1] 연결 준비 완료 확인 (SSE Ready)",
      "vi": "📡 Máy chủ xác nhận [$1] đã sẵn sàng (SSE Ready)",
      "th": "📡 เซิร์ฟเวอร์ยืนยันการเชื่อมต่อ [$1] พร้อมแล้ว (SSE Ready)",
      "id": "📡 Server mengonfirmasi [$1] koneksi siap (SSE Ready)",
      "es": "📡 Servidor confirmó conexión [$1] lista (SSE Ready)",
      "fr": "📡 Serveur a confirmé [$1] prêt (SSE Ready)",
      "pt": "📡 Servidor confirmou conexão [$1] pronta (SSE Ready)",
      "de": "📡 Server bestätigte [$1] Bereitschaft (SSE Ready)",
      "it": "📡 Server confermato [$1] pronto (SSE Ready)",
      "ru": "📡 Сервер подтвердил готовность [$1] (SSE Ready)",
      "tr": "📡 Sunucu [$1] bağlantısının hazır olduğunu onayladı (SSE Ready)",
    }
  },
  {
    regex: /\[(.*?)\]\s*SSE\s*长连接中断:\s*(.*?)，5秒后自动重连\.\.\./g,
    translations: {
      "zh": "[$1] SSE 长连接中断: $2，5秒后自动重连...",
      "en": "[$1] SSE connection interrupted: $2, reconnecting in 5s...",
      "ja": "[$1] SSE 接続が中断: $2、5秒後に自動再接続...",
      "ko": "[$1] SSE 연결 끊김: $2, 5초 후 재연결...",
      "vi": "[$1] Kết nối SSE bị ngắt: $2, tự kết nối lại sau 5 giây...",
      "th": "[$1] การเชื่อมต่อ SSE ขัดข้อง: $2 กำลังเชื่อมต่อใหม่ใน 5 วินาที...",
      "id": "[$1] Koneksi SSE terputus: $2, menyambung ulang dalam 5 dtk...",
      "es": "[$1] Conexión SSE interrumpida: $2, reconectando en 5s...",
      "fr": "[$1] Connexion SSE interrompue : $2, reconnexion dans 5s...",
      "pt": "[$1] Conexão SSE interrompida: $2, reconectando em 5s...",
      "de": "[$1] SSE-Verbindung unterbrochen: $2, Neuverbindung in 5s...",
      "it": "[$1] Connessione SSE interrotta: $2, riconnessione in 5s...",
      "ru": "[$1] Соединение SSE прервано: $2, переподключение через 5 сек...",
      "tr": "[$1] SSE bağlantısı kesildi: $2, 5 sn içinde yeniden bağlanılıyor...",
    }
  },
  {
    regex: /🎬\s*短视频远程渲染工作进程\s*\(ShortVideo Render Worker\)/g,
    translations: {
      "zh": "🎬 短视频远程渲染工作进程 (ShortVideo Render Worker)",
      "en": "🎬 ShortVideo Remote Render Worker (ShortVideo Render Worker)",
      "ja": "🎬 ShortVideo リモートレンダーワーカー (ShortVideo Render Worker)",
      "ko": "🎬 ShortVideo 원격 렌더 워커 (ShortVideo Render Worker)",
      "vi": "🎬 Tiến trình kết xuất từ xa ShortVideo (ShortVideo Render Worker)",
      "th": "🎬 เวิร์กเกอร์เรนเดอร์ระยะไกล ShortVideo (ShortVideo Render Worker)",
      "id": "🎬 Worker Render Jarak Jauh ShortVideo (ShortVideo Render Worker)",
      "es": "🎬 Trabajador de Renderizado Remoto ShortVideo (ShortVideo Render Worker)",
      "fr": "🎬 Worker de Rendu Distant ShortVideo (ShortVideo Render Worker)",
      "pt": "🎬 Worker de Renderização Remota ShortVideo (ShortVideo Render Worker)",
      "de": "🎬 ShortVideo Remote Render Worker (ShortVideo Render Worker)",
      "it": "🎬 Worker Rendering Remoto ShortVideo (ShortVideo Render Worker)",
      "ru": "🎬 Удаленный рабочий процесс рендеринга ShortVideo (ShortVideo Render Worker)",
      "tr": "🎬 ShortVideo Uzaktan İşleme Çalışanı (ShortVideo Render Worker)",
    }
  },
  {
    regex: /💻\s*本机硬件配置:\s*(.*?)\s*\((\d+)\s*核心\)\s*\|\s*内存:\s*([\d.]+ GB)/g,
    translations: {
      "zh": "💻 本机硬件配置: $1 ($2 核心) | 内存: $3",
      "en": "💻 Host Hardware: $1 ($2 Cores) | Memory: $3",
      "ja": "💻 ホストハードウェア: $1 ($2 コア) | メモリ: $3",
      "ko": "💻 호스트 하드웨어: $1 ($2 코어) | 메모리: $3",
      "vi": "💻 Phần cứng máy chủ: $1 ($2 Nhân) | Bộ nhớ: $3",
      "th": "💻 ฮาร์ดแวร์เครื่อง: $1 ($2 คอร์) | หน่วยความจำ: $3",
      "id": "💻 Perangkat Keras Host: $1 ($2 Inti) | Memori: $3",
      "es": "💻 Hardware del sistema: $1 ($2 núcleos) | Memoria: $3",
      "fr": "💻 Matériel hôte : $1 ($2 cœurs) | Mémoire : $3",
      "pt": "💻 Hardware do host: $1 ($2 núcleos) | Memória: $3",
      "de": "💻 Host-Hardware: $1 ($2 Kerne) | Speicher: $3",
      "it": "💻 Hardware host: $1 ($2 core) | Memoria: $3",
      "ru": "💻 Оборудование: $1 ($2 ядер) | Память: $3",
      "tr": "💻 Ana Bilgisayar Donanımı: $1 ($2 Çekirdek) | Bellek: $3",
    }
  },
  {
    regex: /⚡\s*渲染并发配置:\s*(.*)/g,
    translations: {
      "zh": "⚡ 渲染并发配置: $1",
      "en": "⚡ Render Concurrency: $1",
      "ja": "⚡ レンダー並列度: $1",
      "ko": "⚡ 렌더링 동시성: $1",
      "vi": "⚡ Số luồng kết xuất: $1",
      "th": "⚡ การทำงานพร้อมกันเรนเดอร์: $1",
      "id": "⚡ Konkurensi Render: $1",
      "es": "⚡ Concurrencia de renderizado: $1",
      "fr": "⚡ Concurrence de rendu : $1",
      "pt": "⚡ Concorrência de renderização: $1",
      "de": "⚡ Render-Parallelität: $1",
      "it": "⚡ Concorrenza rendering: $1",
      "ru": "⚡ Параллелизм рендеринга: $1",
      "tr": "⚡ İşleme Eşzamanlılığı: $1",
    }
  },
  {
    regex: /🌍\s*指定渲染语言:\s*(.*)/g,
    translations: {
      "zh": "🌍 指定渲染语言: $1",
      "en": "🌍 Target Language: $1",
      "ja": "🌍 指定言語: $1",
      "ko": "🌍 지정 렌더링 언어: $1",
      "vi": "🌍 Ngôn ngữ kết xuất: $1",
      "th": "🌍 ภาษาการเรนเดอร์: $1",
      "id": "🌍 Bahasa Render: $1",
      "es": "🌍 Idioma de renderizado: $1",
      "fr": "🌍 Langue de rendu : $1",
      "pt": "🌍 Idioma de renderização: $1",
      "de": "🌍 Zielsprache: $1",
      "it": "🌍 Lingua di rendering: $1",
      "ru": "🌍 Целевой язык: $1",
      "tr": "🌍 Hedef İşleme Dili: $1",
    }
  },
  {
    regex: /🌐\s*目标服务端:\s*(.*)/g,
    translations: {
      "zh": "🌐 目标服务端: $1",
      "en": "🌐 Target Server: $1",
      "ja": "🌐 ターゲットサーバー: $1",
      "ko": "🌐 대상 서버: $1",
      "vi": "🌐 Máy chủ mục tiêu: $1",
      "th": "🌐 เซิร์ฟเวอร์เป้าหมาย: $1",
      "id": "🌐 Server Target: $1",
      "es": "🌐 Servidor de destino: $1",
      "fr": "🌐 Serveur cible : $1",
      "pt": "🌐 Servidor de destino: $1",
      "de": "🌐 Zielserver: $1",
      "it": "🌐 Server di destinazione: $1",
      "ru": "🌐 Целевой сервер: $1",
      "tr": "🌐 Hedef Sunucu: $1",
    }
  },
  {
    regex: /❌\s*\[登录拦截\]\s*当前未检测到用户登录凭据\s*\(Token\s*为空\)，已终止执行渲染！/g,
    translations: {
      "zh": "❌ [登录拦截] 当前未检测到用户登录凭据 (Token 为空)，已终止执行渲染！",
      "en": "❌ [Auth Required] No user login credentials detected (Token empty), render aborted!",
      "ja": "❌ [認証エラー] ログイン資格情報が検出されませんでした (Tokenが空)、レンダリングを中止しました！",
      "ko": "❌ [로그인 필요] 로그인 자격 증명이 감지되지 않았습니다 (Token 비어있음), 렌더링 중단됨!",
      "vi": "❌ [Yêu cầu đăng nhập] Không phát hiện thông tin đăng nhập (Token trống), đã hủy kết xuất!",
      "th": "❌ [จำเป็นต้องเข้าสู่ระบบ] ตรวจไม่พบข้อมูลการเข้าสู่ระบบ (Token ว่างเปล่า) ยกเลิกการเรนเดอร์!",
      "id": "❌ [Login Diperlukan] Kredensial login tidak terdeteksi (Token kosong), render dibatalkan!",
      "es": "❌ [Autenticación requerida] No se detectaron credenciales (Token vacío), ¡renderizado abortado!",
      "fr": "❌ [Connexion requise] Aucun identifiant détecté (Token vide), rendu interrompu !",
      "pt": "❌ [Login necessário] Nenhuma credencial detectada (Token vazio), renderização cancelada!",
      "de": "❌ [Anmeldung erforderlich] Keine Anmeldedaten erkannt (Token leer), Rendering abgebrochen!",
      "it": "❌ [Accesso richiesto] Nessuna credenziale rilevata (Token vuoto), rendering interrotto!",
      "ru": "❌ [Требуется вход] Учетные данные не найдены (Token пуст), рендеринг отменен!",
      "tr": "❌ [Giriş Gerekli] Oturum bilgisi bulunamadı (Token boş), işleme durduruldu!",
    }
  },
  {
    regex: /💡\s*提示:\s*请先在 ShortVideo 桌面客户端的主站窗口中登录账号后再开始渲染。/g,
    translations: {
      "zh": "💡 提示: 请先在 ShortVideo 桌面客户端的主站窗口中登录账号后再开始渲染。",
      "en": "💡 Tip: Please log in to your account on the main ShortVideo tab first before starting render.",
      "ja": "💡 ヒント: 最初に ShortVideo メインタブでログインしてから開始してください。",
      "ko": "💡 팁: 먼저 ShortVideo 메인 탭에서 로그인한 후 렌더링을 시작하세요.",
      "vi": "💡 Mẹo: Vui lòng đăng nhập tài khoản ở tab chính ShortVideo trước khi kết xuất.",
      "th": "💡 คำแนะนำ: โปรดเข้าสู่ระบบในแท็บหลักของ ShortVideo ก่อนเริ่มเรนเดอร์",
      "id": "💡 Tips: Silakan login di tab utama ShortVideo terlebih dahulu sebelum render.",
      "es": "💡 Consejo: Inicie sesión en la pestaña principal de ShortVideo antes de comenzar a renderizar.",
      "fr": "💡 Astuce : Connectez-vous d'abord dans l'onglet principal ShortVideo avant de lancer le rendu.",
      "pt": "💡 Dica: Faça login na aba principal do ShortVideo primeiro antes de iniciar a renderização.",
      "de": "💡 Hinweis: Bitte melden Sie sich zuerst im ShortVideo-Haupt-Tab an, bevor Sie rendern.",
      "it": "💡 Suggerimento: Accedi prima nella scheda principale di ShortVideo prima di avviare il rendering.",
      "ru": "💡 Совет: Пожалуйста, войдите в аккаунт на главной вкладке ShortVideo перед запуском.",
      "tr": "💡 İpucu: İşlemeye başlamadan önce lütfen ana ShortVideo sekmesinde oturum açın.",
    }
  },
  {
    regex: /轮询异常:\s*(.*)/g,
    translations: {
      "zh": "轮询异常: $1",
      "en": "Polling exception: $1",
      "ja": "ポーリング例外: $1",
      "ko": "폴링 예외: $1",
      "vi": "Ngoại lệ thăm dò: $1",
      "th": "ข้อยกเว้นการสำรวจ: $1",
      "id": "Pengecualian polling: $1",
      "es": "Excepción de sondeo: $1",
      "fr": "Exception de scrutation : $1",
      "pt": "Exceção de sondagem: $1",
      "de": "Polling-Ausnahme: $1",
      "it": "Eccezione polling: $1",
      "ru": "Исключение при опросе: $1",
      "tr": "Yoklama istisnası: $1",
    }
  },
  {
    regex: /拉取待渲染任务失败\s*\(HTTP\s*(\d+)\):\s*(.*)/g,
    translations: {
      "zh": "拉取待渲染任务失败 (HTTP $1): $2",
      "en": "Failed to fetch pending render tasks (HTTP $1): $2",
      "ja": "待機中レンダリングタスクの取得に失敗しました (HTTP $1): $2",
      "ko": "대기 중인 렌더링 작업 가져오기 실패 (HTTP $1): $2",
      "vi": "Lấy danh sách tác vụ kết xuất thất bại (HTTP $1): $2",
      "th": "ดึงงานเรนเดอร์ที่รอดำเนินการล้มเหลว (HTTP $1): $2",
      "id": "Gagal mengambil tugas render tertunda (HTTP $1): $2",
      "es": "Error al obtener tareas de renderizado pendientes (HTTP $1): $2",
      "fr": "Échec de récupération des tâches de rendu en attente (HTTP $1) : $2",
      "pt": "Falha ao buscar tarefas de renderização pendentes (HTTP $1): $2",
      "de": "Abrufen ausstehender Render-Aufgaben fehlgeschlagen (HTTP $1): $2",
      "it": "Impossibile recuperare le attività di rendering in sospeso (HTTP $1): $2",
      "ru": "Не удалось получить ожидающие задачи рендеринга (HTTP $1): $2",
      "tr": "Bekleyen işleme görevleri alınamadı (HTTP $1): $2",
    }
  },
  {
    regex: /拉取待渲染任务失败:\s*服务端响应格式不符合预期/g,
    translations: {
      "zh": "拉取待渲染任务失败: 服务端响应格式不符合预期",
      "en": "Failed to fetch pending render tasks: unexpected server response format",
      "ja": "待機タスク取得失敗: サーバー応答形式が不正です",
      "ko": "대기 작업 가져오기 실패: 서버 응답 형식이 예상과 다릅니다",
      "vi": "Lấy tác vụ thất bại: định dạng phản hồi máy chủ không hợp lệ",
      "th": "ดึงงานล้มเหลว: รูปแบบการตอบกลับของเซิร์ฟเวอร์ไม่ถูกต้อง",
      "id": "Gagal mengambil tugas: format respons server tidak sesuai",
      "es": "Error al obtener tareas: formato de respuesta del servidor inesperado",
      "fr": "Échec de récupération des tâches : format de réponse serveur inattendu",
      "pt": "Falha ao buscar tarefas: formato de resposta do servidor inesperado",
      "de": "Aufgabenabruf fehlgeschlagen: unerwartetes Server-Antwortformat",
      "it": "Recupero attività non riuscito: formato risposta server imprevisto",
      "ru": "Ошибка получения задач: неожиданный формат ответа сервера",
      "tr": "Görevler alınamadı: beklenmeyen sunucu yanıt biçimi",
    }
  },
  {
    regex: /连接渲染调度服务端失败\s*\((.*?)\):\s*(.*)/g,
    translations: {
      "zh": "连接渲染调度服务端失败 ($1): $2",
      "en": "Failed to connect to render scheduler server ($1): $2",
      "ja": "レンダースケジューラーサーバーへの接続に失敗しました ($1): $2",
      "ko": "렌더 스케줄러 서버 연결 실패 ($1): $2",
      "vi": "Kết nối máy chủ lập lịch kết xuất thất bại ($1): $2",
      "th": "เชื่อมต่อเซิร์ฟเวอร์จัดคิวเรนเดอร์ล้มเหลว ($1): $2",
      "id": "Gagal terhubung ke server penjadwal render ($1): $2",
      "es": "Error al conectar con el servidor de programación ($1): $2",
      "fr": "Échec de connexion au serveur de planification ($1) : $2",
      "pt": "Falha ao conectar ao servidor de agendamento ($1): $2",
      "de": "Verbindung zum Render-Planer-Server fehlgeschlagen ($1): $2",
      "it": "Connessione al server di pianificazione non riuscita ($1): $2",
      "ru": "Не удалось подключиться к серверу планировщика ($1): $2",
      "tr": "İşleme zamanlayıcı sunucusuna bağlanılamadı ($1): $2",
    }
  },
  {
    regex: /(?:⚠️\s*)?\[鉴权警告\]\s*当前未传入登录 Token \(CURRENT_AUTH_TOKEN 为空\)，代理上传将被服务端拒绝 \(401\)/g,
    translations: {
      "zh": "⚠️ [鉴权警告] 当前未传入登录 Token (CURRENT_AUTH_TOKEN 为空)，代理上传将被服务端拒绝 (401)",
      "en": "⚠️ [Auth Warning] No login token provided (CURRENT_AUTH_TOKEN is empty); proxy upload will be rejected (401)",
      "ja": "⚠️ [認証警告] ログイントークンが指定されていません (CURRENT_AUTH_TOKEN が空)。プロキシアップロードは拒否されます (401)",
      "ko": "⚠️ [인증 경고] 로그인 토큰이 없습니다 (CURRENT_AUTH_TOKEN 비어 있음). 프록시 업로드가 거부됩니다 (401)",
      "vi": "⚠️ [Cảnh báo xác thực] Chưa truyền Token đăng nhập (CURRENT_AUTH_TOKEN trống); tải qua proxy sẽ bị từ chối (401)",
      "th": "⚠️ [คำเตือนการยืนยันตัวตน] ไม่มีโทเค็นเข้าสู่ระบบ (CURRENT_AUTH_TOKEN ว่าง) การอัปโหลดผ่านพร็อกซีจะถูกปฏิเสธ (401)",
      "id": "⚠️ [Peringatan Autentikasi] Token login kosong; unggahan proksi akan ditolak server (401)",
      "es": "⚠️ [Advertencia de autenticación] No se proporcionó token de inicio de sesión; la carga proxy será rechazada (401)",
      "fr": "⚠️ [Avertissement Auth] Aucun jeton de connexion fourni ; le téléversement proxy sera rejeté (401)",
      "pt": "⚠️ [Aviso de Autenticação] Token de login não fornecido; o upload por proxy será rejeitado (401)",
      "de": "⚠️ [Auth-Warnung] Kein Login-Token angegeben; Proxy-Upload wird abgelehnt (401)",
      "it": "⚠️ [Avviso Auth] Nessun token di accesso fornito; il caricamento proxy verrà rifiutato (401)",
      "ru": "⚠️ [Предупреждение авторизации] Токен входа не передан; загрузка через прокси будет отклонена (401)",
      "tr": "⚠️ [Yetki Uyarısı] Oturum belirteci sağlanmadı (CURRENT_AUTH_TOKEN boş); proxy yüklemesi reddedilecek (401)",
    }
  },
  {
    regex: /📦\s*检测到客户端内置预编译 Remotion 渲染核心 \((.*?)\)，正在注入 \[(.*?)\] 运行缓存\.\.\./g,
    translations: {
      "zh": "📦 检测到客户端内置预编译 Remotion 渲染核心 ($1)，正在注入 [$2] 运行缓存...",
      "en": "📦 Detected built-in precompiled Remotion bundle ($1), hydrating [$2] runtime cache...",
      "ja": "📦 内蔵の事前コンパイル済み Remotion バンドル ($1) を検出、[$2] ランタイムキャッシュに展開中...",
      "ko": "📦 내장 사전 컴파일된 Remotion 번들 ($1) 감지, [$2] 런타임 캐시 구성 중...",
      "vi": "📦 Phát hiện gói Remotion biên dịch sẵn ($1), đang nạp vào bộ nhớ đệm [$2]...",
      "th": "📦 พบชุดแกนเรนเดอร์ Remotion สำเร็จรูปในตัว ($1) กำลังติดตั้งลงแคช [$2]...",
      "id": "📦 Paket inti Remotion bawaan terdeteksi ($1), menyiapkan cache [$2]...",
      "es": "📦 Núcleo Remotion precompilado detectado ($1), preparando caché de ejecución [$2]...",
      "fr": "📦 Bundle Remotion précompilé détecté ($1), préparation du cache [$2]...",
      "pt": "📦 Núcleo Remotion pré-compilado detectado ($1), preparando cache [$2]...",
      "de": "📦 Vorkompiliertes Remotion-Bundle erkannt ($1), befülle [$2] Laufzeit-Cache...",
      "it": "📦 Bundle Remotion precompilato rilevato ($1), preparazione cache [$2]...",
      "ru": "📦 Обнаружен встроенный бандл Remotion ($1), подготовка кэша [$2]...",
      "tr": "📦 Yerleşik önceden derlenmiş Remotion paketi algılandı ($1), [$2] önbelleği hazırlanıyor...",
    }
  },
  {
    regex: /✅\s*\[(.*?)\]\s*内置 Remotion 渲染核心固化就绪:\s*(.*?)，免源码秒级执行！/g,
    translations: {
      "zh": "✅ [$1] 内置 Remotion 渲染核心固化就绪: $2，免源码秒级执行！",
      "en": "✅ [$1] Built-in Remotion bundle ready: $2 (instant execution without source rebuild!)",
      "ja": "✅ [$1] 内蔵 Remotion バンドルの準備完了: $2（ソース不要で即時実行！）",
      "ko": "✅ [$1] 내장 Remotion 번들 준비 완료: $2 (소스 없이 즉시 실행!)",
      "vi": "✅ [$1] Lõi kết xuất Remotion tích hợp sẵn sàng: $2 (chạy tức thì không cần mã nguồn!)",
      "th": "✅ [$1] แกนเรนเดอร์ Remotion ในตัวพร้อมใช้งาน: $2 (ทำงานทันทีไม่ต้องสร้างใหม่!)",
      "id": "✅ [$1] Inti render Remotion bawaan siap: $2 (eksekusi instan tanpa kompilasi!)",
      "es": "✅ [$1] Núcleo Remotion integrado listo: $2 (¡ejecución instantánea sin recompilar!)",
      "fr": "✅ [$1] Bundle Remotion intégré prêt : $2 (exécution instantanée sans code source !)",
      "pt": "✅ [$1] Núcleo Remotion integrado pronto: $2 (execução instantânea sem recompilar!)",
      "de": "✅ [$1] Integriertes Remotion-Bundle bereit: $2 (Sofortstart ohne Quellcode!)",
      "it": "✅ [$1] Bundle Remotion integrato pronto: $2 (esecuzione istantanea senza sorgenti!)",
      "ru": "✅ [$1] Встроенный бандл Remotion готов: $2 (мгновенный запуск без исходников!)",
      "tr": "✅ [$1] Yerleşik Remotion paketi hazır: $2 (kaynak kod olmadan anında yürütme!)",
    }
  },
  {
    regex: /⚠️\s*复制内置资源警告:\s*(.*?)，直接挂载内置核心路径使用/g,
    translations: {
      "zh": "⚠️ 复制内置资源警告: $1，直接挂载内置核心路径使用",
      "en": "⚠️ Built-in bundle copy warning: $1; mounting built-in path directly",
      "ja": "⚠️ 内蔵リソースのコピー警告: $1。内蔵パスを直接マウントして使用します",
      "ko": "⚠️ 내장 리소스 복사 경고: $1. 내장 경로를 직접 마운트하여 사용합니다",
      "vi": "⚠️ Cảnh báo sao chép tài nguyên sẵn có: $1; gắn trực tiếp đường dẫn gốc",
      "th": "⚠️ คำเตือนการคัดลอกทรัพยากรในตัว: $1 จะใช้เส้นทางแกนหลักในตัวโดยตรง",
      "id": "⚠️ Peringatan salin sumber bawaan: $1; memasang jalur inti bawaan langsung",
      "es": "⚠️ Aviso al copiar núcleo integrado: $1; usando la ruta integrada directamente",
      "fr": "⚠️ Avertissement de copie du bundle intégré : $1 ; montage direct du chemin intégré",
      "pt": "⚠️ Aviso ao copiar núcleo integrado: $1; usando caminho integrado diretamente",
      "de": "⚠️ Warnung beim Kopieren des Bundles: $1; binde integrierten Pfad direkt ein",
      "it": "⚠️ Avviso copia risorse integrate: $1; utilizzo diretto del percorso integrato",
      "ru": "⚠️ Предупреждение копирования ресурсов: $1; прямое подключение встроенного пути",
      "tr": "⚠️ Yerleşik kaynak kopyalama uyarısı: $1; yerleşik yol doğrudan kullanılıyor",
    }
  },
  {
    regex: /⚙️\s*正在通过 Remotion CLI 编译 \[(.*?)\] 专属渲染核心:\s*(.*?)\.\.\./g,
    translations: {
      "zh": "⚙️ 正在通过 Remotion CLI 编译 [$1] 专属渲染核心: $2...",
      "en": "⚙️ Bundling [$1] Remotion core via Remotion CLI: $2...",
      "ja": "⚙️ Remotion CLI で [$1] 専用コアをバンドル中: $2...",
      "ko": "⚙️ Remotion CLI로 [$1] 전용 렌더 코어 번들링 중: $2...",
      "vi": "⚙️ Đang biên dịch lõi Remotion [$1] qua Remotion CLI: $2...",
      "th": "⚙️ กำลังคอมไพล์แกนเรนเดอร์ [$1] ผ่าน Remotion CLI: $2...",
      "id": "⚙️ Mengompilasi inti Remotion [$1] via Remotion CLI: $2...",
      "es": "⚙️ Compilando núcleo Remotion [$1] mediante Remotion CLI: $2...",
      "fr": "⚙️ Compilation du cœur Remotion [$1] via Remotion CLI : $2...",
      "pt": "⚙️ Compilando núcleo Remotion [$1] via Remotion CLI: $2...",
      "de": "⚙️ Kompiliere [$1] Remotion-Kern über Remotion CLI: $2...",
      "it": "⚙️ Compilazione core Remotion [$1] tramite Remotion CLI: $2...",
      "ru": "⚙️ Сборка ядра Remotion [$1] через Remotion CLI: $2...",
      "tr": "⚙️ Remotion CLI üzerinden [$1] işleme çekirdeği derleniyor: $2...",
    }
  },
  {
    regex: /✅\s*\[(.*?)\]\s*Remotion 渲染核心编译成功:\s*(.*)/g,
    translations: {
      "zh": "✅ [$1] Remotion 渲染核心编译成功: $2",
      "en": "✅ [$1] Remotion bundle compiled successfully: $2",
      "ja": "✅ [$1] Remotion バンドルのコンパイルに成功しました: $2",
      "ko": "✅ [$1] Remotion 렌더 코어 컴파일 성공: $2",
      "vi": "✅ [$1] Biên dịch lõi Remotion thành công: $2",
      "th": "✅ [$1] คอมไพล์แกนเรนเดอร์ Remotion สำเร็จ: $2",
      "id": "✅ [$1] Kompilasi inti Remotion berhasil: $2",
      "es": "✅ [$1] Núcleo Remotion compilado con éxito: $2",
      "fr": "✅ [$1] Compilation du cœur Remotion réussie : $2",
      "pt": "✅ [$1] Núcleo Remotion compilado com sucesso: $2",
      "de": "✅ [$1] Remotion-Kern erfolgreich kompiliert: $2",
      "it": "✅ [$1] Compilazione core Remotion riuscita: $2",
      "ru": "✅ [$1] Сборка ядра Remotion успешна: $2",
      "tr": "✅ [$1] Remotion çekirdeği başarıyla derlendi: $2",
    }
  },
  {
    regex: /⚠️\s*动态编译 Remotion 核心失败:\s*(.*)/g,
    translations: {
      "zh": "⚠️ 动态编译 Remotion 核心失败: $1",
      "en": "⚠️ Dynamic Remotion core bundling failed: $1",
      "ja": "⚠️ Remotion コアの動的コンパイルに失敗しました: $1",
      "ko": "⚠️ 동적 Remotion 코어 번들링 실패: $1",
      "vi": "⚠️ Biên dịch động lõi Remotion thất bại: $1",
      "th": "⚠️ การคอมไพล์แกน Remotion แบบไดนามิกล้มเหลว: $1",
      "id": "⚠️ Kompilasi dinamis inti Remotion gagal: $1",
      "es": "⚠️ Falló la compilación dinámica de Remotion: $1",
      "fr": "⚠️ Échec de la compilation dynamique de Remotion : $1",
      "pt": "⚠️ Falha na compilação dinâmica do Remotion: $1",
      "de": "⚠️ Dynamische Kompilierung des Remotion-Kerns fehlgeschlagen: $1",
      "it": "⚠️ Compilazione dinamica core Remotion non riuscita: $1",
      "ru": "⚠️ Ошибка динамической сборки Remotion: $1",
      "tr": "⚠️ Dinamik Remotion çekirdeği derlemesi başarısız: $1",
    }
  },
  {
    regex: /📦\s*正在从已有核心包派生 \[(.*?)\] 专属缓存目录:\s*(.*?)\.\.\./g,
    translations: {
      "zh": "📦 正在从已有核心包派生 [$1] 专属缓存目录: $2...",
      "en": "📦 Deriving [$1] cache directory from existing base bundle: $2...",
      "ja": "📦 既存のコアバンドルから [$1] 専用キャッシュを派生中: $2...",
      "ko": "📦 기존 코어 번들에서 [$1] 전용 캐시 디렉터리 파생 중: $2...",
      "vi": "📦 Đang tạo thư mục cache riêng [$1] từ gói lõi sẵn có: $2...",
      "th": "📦 กำลังสร้างไดเรกทอรีแคชเฉพาะ [$1] จากแพ็กเกจหลักที่มีอยู่: $2...",
      "id": "📦 Menurunkan direktori cache [$1] dari paket inti yang ada: $2...",
      "es": "📦 Derivando directorio de caché [$1] desde el paquete base: $2...",
      "fr": "📦 Dérivation du cache dédié [$1] depuis le bundle existant : $2...",
      "pt": "📦 Derivando diretório de cache [$1] do pacote base existente: $2...",
      "de": "📦 Leite [$1] Cache-Verzeichnis vom Basis-Bundle ab: $2...",
      "it": "📦 Derivazione directory cache [$1] dal bundle esistente: $2...",
      "ru": "📦 Создание кэша [$1] из существующего базового бандла: $2...",
      "tr": "📦 Mevcut çekirdek paketten [$1] özel önbellek dizini türetiliyor: $2...",
    }
  },
  {
    regex: /✅\s*成功就绪 \[(.*?)\] 专属渲染核心缓存:\s*(.*)/g,
    translations: {
      "zh": "✅ 成功就绪 [$1] 专属渲染核心缓存: $2",
      "en": "✅ Dedicated [$1] Remotion cache ready: $2",
      "ja": "✅ [$1] 専用レンダーキャッシュの準備完了: $2",
      "ko": "✅ [$1] 전용 렌더 캐시 준비 완료: $2",
      "vi": "✅ Bộ nhớ đệm riêng [$1] đã sẵn sàng: $2",
      "th": "✅ แคชแกนเรนเดอร์เฉพาะ [$1] พร้อมใช้งานแล้ว: $2",
      "id": "✅ Cache inti render [$1] siap: $2",
      "es": "✅ Caché dedicada [$1] lista: $2",
      "fr": "✅ Cache dédié [$1] prêt : $2",
      "pt": "✅ Cache dedicado [$1] pronto: $2",
      "de": "✅ Dedizierter [$1] Cache bereit: $2",
      "it": "✅ Cache dedicata [$1] pronta: $2",
      "ru": "✅ Выделенный кэш [$1] готов: $2",
      "tr": "✅ [$1] özel işleme çekirdeği önbelleği hazır: $2",
    }
  },
  {
    regex: /⚠️\s*派生专属缓存跳过:\s*(.*)/g,
    translations: {
      "zh": "⚠️ 派生专属缓存跳过: $1",
      "en": "⚠️ Skipped deriving dedicated cache: $1",
      "ja": "⚠️ 専用キャッシュの派生をスキップしました: $1",
      "ko": "⚠️ 전용 캐시 파생 건너뜀: $1",
      "vi": "⚠️ Bỏ qua tạo cache riêng: $1",
      "th": "⚠️ ข้ามการสร้างแคชเฉพาะ: $1",
      "id": "⚠️ Penurunan cache khusus dilewati: $1",
      "es": "⚠️ Derivación de caché dedicada omitida: $1",
      "fr": "⚠️ Dérivation du cache dédié ignorée : $1",
      "pt": "⚠️ Derivação de cache dedicado ignorada: $1",
      "de": "⚠️ Ableitung des dedizierten Cache übersprungen: $1",
      "it": "⚠️ Derivazione cache dedicata saltata: $1",
      "ru": "⚠️ Пропуск создания выделенного кэша: $1",
      "tr": "⚠️ Özel önbellek türetme atlandı: $1",
    }
  },
  {
    regex: /❌\s*客户端视频渲染核心组件缺失，未检测到 \[(.*?)\] 预编译包。请重新安装客户端以恢复渲染功能。/g,
    translations: {
      "zh": "❌ 客户端视频渲染核心组件缺失，未检测到 [$1] 预编译包。请重新安装客户端以恢复渲染功能。",
      "en": "❌ Missing client video render core component: precompiled bundle [$1] not found. Please reinstall the app to restore rendering.",
      "ja": "❌ クライアントのレンダリングコアが見つかりません ([$1])。再インストールしてください。",
      "ko": "❌ 클라이언트 렌더링 코어 구성 요소 누락: 사전 컴파일 패키지 [$1]을(를) 찾을 수 없습니다. 앱을 다시 설치해 주세요.",
      "vi": "❌ Thiếu lõi kết xuất video: không tìm thấy gói biên dịch sẵn [$1]. Vui lòng cài đặt lại ứng dụng.",
      "th": "❌ ขาดคอมโพเนนต์หลักในการเรนเดอร์วิดีโอ ไม่พบแพ็กเกจ [$1] กรุณาติดตั้งแอปพลิเคชันใหม่",
      "id": "❌ Komponen inti render video hilang: paket [$1] tidak ditemukan. Harap instal ulang aplikasi.",
      "es": "❌ Falta el componente principal de renderizado: no se encontró [$1]. Reinstale la aplicación.",
      "fr": "❌ Composant de rendu manquant : bundle précompilé [$1] introuvable. Veuillez réinstaller l'application.",
      "pt": "❌ Componente principal de renderização ausente: pacote [$1] não encontrado. Reinstale o aplicativo.",
      "de": "❌ Render-Kernkomponente fehlt: Bundle [$1] nicht gefunden. Bitte App neu installieren.",
      "it": "❌ Componente di rendering mancante: pacchetto [$1] non trovato. Reinstalla l'applicazione.",
      "ru": "❌ Отсутствует компонент рендеринга: пакет [$1] не найден. Переустановите приложение.",
      "tr": "❌ İstemci video işleme çekirdeği eksik: [$1] paketi bulunamadı. Lütfen uygulamayı yeniden yükleyin.",
    }
  },
  {
    regex: /📥\s*正在同步 Remotion 本地静态素材 \((.*?)\)\.\.\./g,
    translations: {
      "zh": "📥 正在同步 Remotion 本地静态素材 ($1)...",
      "en": "📥 Syncing Remotion local static assets ($1)...",
      "ja": "📥 Remotion ローカル静的アセットを同期中 ($1)...",
      "ko": "📥 Remotion 로컬 정적 에셋 동기화 중 ($1)...",
      "vi": "📥 Đang đồng bộ tài nguyên tĩnh cục bộ Remotion ($1)...",
      "th": "📥 กำลังซิงค์ไฟล์ทรัพยากร Remotion ในเครื่อง ($1)...",
      "id": "📥 Menyinkronkan aset statis lokal Remotion ($1)...",
      "es": "📥 Sincronizando recursos estáticos locales de Remotion ($1)...",
      "fr": "📥 Synchronisation des ressources statiques Remotion ($1)...",
      "pt": "📥 Sincronizando recursos estáticos locais do Remotion ($1)...",
      "de": "📥 Synchronisiere lokale statische Remotion-Assets ($1)...",
      "it": "📥 Sincronizzazione asset statici locali Remotion ($1)...",
      "ru": "📥 Синхронизация локальных ресурсов Remotion ($1)...",
      "tr": "📥 Remotion yerel statik kaynakları senkronize ediliyor ($1)...",
    }
  },
  {
    regex: /🚀\s*执行渲染命令\s*\(并发:\s*(.*?)\):\s*(.*)/g,
    translations: {
      "zh": "🚀 执行渲染命令 (并发: $1): $2",
      "en": "🚀 Running render command (Concurrency: $1): $2",
      "ja": "🚀 レンダーコマンド実行中 (並列度: $1): $2",
      "ko": "🚀 렌더링 명령 실행 중 (동시성: $1): $2",
      "vi": "🚀 Chạy lệnh kết xuất (Đồng thời: $1): $2",
      "th": "🚀 กำลังเรียกคำสั่งเรนเดอร์ (พร้อมกัน: $1): $2",
      "id": "🚀 Menjalankan perintah render (Konkurensi: $1): $2",
      "es": "🚀 Ejecutando comando de renderizado (Concurrencia: $1): $2",
      "fr": "🚀 Exécution de la commande de rendu (Concurrence : $1) : $2",
      "pt": "🚀 Executando comando de renderização (Concorrência: $1): $2",
      "de": "🚀 Führe Render-Befehl aus (Parallelität: $1): $2",
      "it": "🚀 Esecuzione comando di rendering (Concorrenza: $1): $2",
      "ru": "🚀 Запуск команды рендеринга (Параллелизм: $1): $2",
      "tr": "🚀 İşleme komutu çalıştırılıyor (Eşzamanlılık: $1): $2",
    }
  },
  {
    regex: /⚡\s*检测到本地历史 Chromium 缓存，正在提升至全局共享目录:\s*(.*)/g,
    translations: {
      "zh": "⚡ 检测到本地历史 Chromium 缓存，正在提升至全局共享目录: $1",
      "en": "⚡ Detected local Chromium cache, promoting to shared global directory: $1",
      "ja": "⚡ ローカルの Chromium キャッシュを検出し、共有ディレクトリへ移行中: $1",
      "ko": "⚡ 로컬 Chromium 캐시 감지됨, 공유 전역 디렉터리로 승격 중: $1",
      "vi": "⚡ Phát hiện bộ nhớ đệm Chromium cục bộ, đang chuyển lên thư mục dùng chung: $1",
      "th": "⚡ พบแคช Chromium ในเครื่อง กำลังย้ายไปยังไดเรกทอรีที่ใช้ร่วมกัน: $1",
      "id": "⚡ Cache Chromium lokal terdeteksi, memindahkan ke direktori bersama: $1",
      "es": "⚡ Caché local de Chromium detectada, promoviendo a directorio global compartido: $1",
      "fr": "⚡ Cache Chromium local détecté, promotion vers le répertoire partagé : $1",
      "pt": "⚡ Cache local do Chromium detectado, movendo para o diretório global compartilhado: $1",
      "de": "⚡ Lokaler Chromium-Cache erkannt, verschiebe in globales Verzeichnis: $1",
      "it": "⚡ Cache Chromium locale rilevata, spostamento nella directory condivisa: $1",
      "ru": "⚡ Обнаружен локальный кэш Chromium, перенос в общий каталог: $1",
      "tr": "⚡ Yerel Chromium önbelleği algılandı, paylaşılan genel dizine taşınıyor: $1",
    }
  },
  {
    regex: /R2\s*微积分\s*FRQ\s*中文视频上传/g,
    translations: {
      "zh": "R2 微积分 FRQ 中文视频上传",
      "en": "R2 AP Calculus FRQ Chinese video upload",
      "ja": "R2 AP 微積分 FRQ 中国語動画アップロード",
      "ko": "R2 AP 미적분 FRQ 중국어 동영상 업로드",
      "vi": "Tải lên video tiếng Trung AP Calculus FRQ lên R2",
      "th": "อัปโหลดวิดีโอภาษาจีน AP Calculus FRQ ไปยัง R2",
      "id": "Unggah video Mandarin AP Calculus FRQ ke R2",
      "es": "Subida a R2 de video en chino AP Calculus FRQ",
      "fr": "Téléversement R2 vidéo chinoise AP Calculus FRQ",
      "pt": "Upload R2 do vídeo em chinês AP Calculus FRQ",
      "de": "R2-Upload chinesisches Video AP Calculus FRQ",
      "it": "Caricamento R2 video cinese AP Calculus FRQ",
      "ru": "Загрузка в R2 китайского видео AP Calculus FRQ",
      "tr": "R2 AP Calculus FRQ Çince video yükleme",
    }
  },
  {
    regex: /R2\s*微积分\s*FRQ\s*英文视频上传/g,
    translations: {
      "zh": "R2 微积分 FRQ 英文视频上传",
      "en": "R2 AP Calculus FRQ English video upload",
      "ja": "R2 AP 微積分 FRQ 英語動画アップロード",
      "ko": "R2 AP 미적분 FRQ 영어 동영상 업로드",
      "vi": "Tải lên video tiếng Anh AP Calculus FRQ lên R2",
      "th": "อัปโหลดวิดีโอภาษาอังกฤษ AP Calculus FRQ ไปยัง R2",
      "id": "Unggah video Inggris AP Calculus FRQ ke R2",
      "es": "Subida a R2 de video en inglés AP Calculus FRQ",
      "fr": "Téléversement R2 vidéo anglaise AP Calculus FRQ",
      "pt": "Upload R2 do vídeo em inglês AP Calculus FRQ",
      "de": "R2-Upload englisches Video AP Calculus FRQ",
      "it": "Caricamento R2 video inglese AP Calculus FRQ",
      "ru": "Загрузка в R2 английского видео AP Calculus FRQ",
      "tr": "R2 AP Calculus FRQ İngilizce video yükleme",
    }
  },
  {
    regex: /R2\s*微积分中文视频上传/g,
    translations: {
      "zh": "R2 微积分中文视频上传",
      "en": "R2 AP Calculus Chinese video upload",
      "ja": "R2 AP 微積分中国語動画アップロード",
      "ko": "R2 AP 미적분 중국어 동영상 업로드",
      "vi": "Tải lên video tiếng Trung AP Calculus lên R2",
      "th": "อัปโหลดวิดีโอภาษาจีน AP Calculus ไปยัง R2",
      "id": "Unggah video Mandarin AP Calculus ke R2",
      "es": "Subida a R2 de video en chino AP Calculus",
      "fr": "Téléversement R2 vidéo chinoise AP Calculus",
      "pt": "Upload R2 do vídeo em chinês AP Calculus",
      "de": "R2-Upload chinesisches Video AP Calculus",
      "it": "Caricamento R2 video cinese AP Calculus",
      "ru": "Загрузка в R2 китайского видео AP Calculus",
      "tr": "R2 AP Calculus Çince video yükleme",
    }
  },
  {
    regex: /R2\s*微积分英文视频上传/g,
    translations: {
      "zh": "R2 微积分英文视频上传",
      "en": "R2 AP Calculus English video upload",
      "ja": "R2 AP 微積分英語動画アップロード",
      "ko": "R2 AP 미적분 영어 동영상 업로드",
      "vi": "Tải lên video tiếng Anh AP Calculus lên R2",
      "th": "อัปโหลดวิดีโอภาษาอังกฤษ AP Calculus ไปยัง R2",
      "id": "Unggah video Inggris AP Calculus ke R2",
      "es": "Subida a R2 de video en inglés AP Calculus",
      "fr": "Téléversement R2 vidéo anglaise AP Calculus",
      "pt": "Upload R2 do vídeo em inglês AP Calculus",
      "de": "R2-Upload englisches Video AP Calculus",
      "it": "Caricamento R2 video inglese AP Calculus",
      "ru": "Загрузка в R2 английского видео AP Calculus",
      "tr": "R2 AP Calculus İngilizce video yükleme",
    }
  },
  {
    regex: /微积分 FRQ 视频渲染产物未能成功生成或上传/g,
    translations: {
      "zh": "微积分 FRQ 视频渲染产物未能成功生成或上传",
      "en": "AP Calculus FRQ video output failed to render or upload",
      "ja": "AP 微積分 FRQ 動画の生成またはアップロードに失敗しました",
      "ko": "AP 미적분 FRQ 비디오 생성 또는 업로드에 실패했습니다",
      "vi": "Không thể kết xuất hoặc tải lên sản phẩm video AP Calculus FRQ",
      "th": "สร้างหรืออัปโหลดวิดีโอ AP Calculus FRQ ไม่สำเร็จ",
      "id": "Gagal merender atau mengunggah video AP Calculus FRQ",
      "es": "Error al generar o subir el video de AP Calculus FRQ",
      "fr": "Échec de génération ou de téléversement de la vidéo AP Calculus FRQ",
      "pt": "Falha ao renderizar ou enviar o vídeo AP Calculus FRQ",
      "de": "AP Calculus FRQ-Video konnte nicht gerendert oder hochgeladen werden",
      "it": "Rendering o caricamento del video AP Calculus FRQ non riuscito",
      "ru": "Не удалось отрендерить или загрузить видео AP Calculus FRQ",
      "tr": "AP Calculus FRQ video çıktısı oluşturulamadı veya yüklenemedi",
    }
  },
  {
    regex: /微积分视频渲染产物未能成功生成或上传/g,
    translations: {
      "zh": "微积分视频渲染产物未能成功生成或上传",
      "en": "AP Calculus video output failed to render or upload",
      "ja": "AP 微積分動画の生成またはアップロードに失敗しました",
      "ko": "AP 미적분 비디오 생성 또는 업로드에 실패했습니다",
      "vi": "Không thể kết xuất hoặc tải lên sản phẩm video AP Calculus",
      "th": "สร้างหรืออัปโหลดวิดีโอ AP Calculus ไม่สำเร็จ",
      "id": "Gagal merender atau mengunggah video AP Calculus",
      "es": "Error al generar o subir el video de AP Calculus",
      "fr": "Échec de génération ou de téléversement de la vidéo AP Calculus",
      "pt": "Falha ao renderizar ou enviar o vídeo AP Calculus",
      "de": "AP Calculus-Video konnte nicht gerendert oder hochgeladen werden",
      "it": "Rendering o caricamento del video AP Calculus non riuscito",
      "ru": "Не удалось отрендерить или загрузить видео AP Calculus",
      "tr": "AP Calculus video çıktısı oluşturulamadı veya yüklenemedi",
    }
  },
  {
    regex: /🎯\s*拾取待渲染任务:\s*\[(.*?)\]\s*(.*)/g,
    translations: {
      "zh": "🎯 拾取待渲染任务: [$1] $2",
      "en": "🎯 Picked up pending render task: [$1] $2",
      "ja": "🎯 レンダリング待ちタスクを取得: [$1] $2",
      "ko": "🎯 대기 중인 렌더링 작업 선택: [$1] $2",
      "vi": "🎯 Đã nhận tác vụ chờ kết xuất: [$1] $2",
      "th": "🎯 รับงานเรนเดอร์ที่รอดำเนินการ: [$1] $2",
      "id": "🎯 Mengambil tugas render tertunda: [$1] $2",
      "es": "🎯 Tarea de renderizado pendiente obtenida: [$1] $2",
      "fr": "🎯 Tâche de rendu en attente récupérée : [$1] $2",
      "pt": "🎯 Tarefa de renderização pendente obtida: [$1] $2",
      "de": "🎯 Ausstehende Render-Aufgabe übernommen: [$1] $2",
      "it": "🎯 Attività di rendering in sospeso acquisita: [$1] $2",
      "ru": "🎯 Взята задача на рендеринг: [$1] $2",
      "tr": "🎯 Bekleyen işleme görevi alındı: [$1] $2",
    }
  },
  {
    regex: /📂\s*存储目录路径:\s*(.*)/g,
    translations: {
      "zh": "📂 存储目录路径: $1",
      "en": "📂 Storage directory path: $1",
      "ja": "📂 ストレージディレクトリパス: $1",
      "ko": "📂 저장 디렉터리 경로: $1",
      "vi": "📂 Đường dẫn thư mục lưu trữ: $1",
      "th": "📂 เส้นทางไดเรกทอรีจัดเก็บ: $1",
      "id": "📂 Jalur direktori penyimpanan: $1",
      "es": "📂 Ruta del directorio de almacenamiento: $1",
      "fr": "📂 Chemin du répertoire de stockage : $1",
      "pt": "📂 Caminho do diretório de armazenamento: $1",
      "de": "📂 Speicherverzeichnispfad: $1",
      "it": "📂 Percorso directory di archiviazione: $1",
      "ru": "📂 Путь к каталогу хранения: $1",
      "tr": "📂 Depolama dizini yolu: $1",
    }
  },
  {
    regex: /💾\s*本地存储位置:\s*(.*)/g,
    translations: {
      "zh": "💾 本地存储位置: $1",
      "en": "💾 Local save location: $1",
      "ja": "💾 ローカル保存先: $1",
      "ko": "💾 로컬 저장 위치: $1",
      "vi": "💾 Vị trí lưu cục bộ: $1",
      "th": "💾 ตำแหน่งบันทึกในเครื่อง: $1",
      "id": "💾 Lokasi penyimpanan lokal: $1",
      "es": "💾 Ubicación de guardado local: $1",
      "fr": "💾 Emplacement de sauvegarde local : $1",
      "pt": "💾 Local de salvamento local: $1",
      "de": "💾 Lokaler Speicherort: $1",
      "it": "💾 Posizione salvataggio locale: $1",
      "ru": "💾 Локальный путь сохранения: $1",
      "tr": "💾 Yerel kayıt konumu: $1",
    }
  },
  {
    regex: /🔑\s*携带用户鉴权凭据:\s*(.*)/g,
    translations: {
      "zh": "🔑 携带用户鉴权凭据: $1",
      "en": "🔑 Using user auth credentials: $1",
      "ja": "🔑 ユーザー認証資格情報を使用中: $1",
      "ko": "🔑 사용자 인증 자격 증명 사용 중: $1",
      "vi": "🔑 Đang sử dụng thông tin xác thực người dùng: $1",
      "th": "🔑 ใช้ข้อมูลยืนยันตัวตนผู้ใช้: $1",
      "id": "🔑 Menggunakan kredensial autentikasi pengguna: $1",
      "es": "🔑 Usando credenciales de usuario: $1",
      "fr": "🔑 Utilisation des identifiants utilisateur : $1",
      "pt": "🔑 Usando credenciais do usuário: $1",
      "de": "🔑 Verwende Benutzer-Anmeldedaten: $1",
      "it": "🔑 Uso credenziali utente: $1",
      "ru": "🔑 Используются учетные данные пользователя: $1",
      "tr": "🔑 Kullanıcı kimlik doğrulama bilgisi kullanılıyor: $1",
    }
  },
  {
    regex: /⚠️\s*提示:\s*当前未检测到登录 Token，若需服务端代理上传，请先在桌面客户端登录账号/g,
    translations: {
      "zh": "⚠️ 提示: 当前未检测到登录 Token，若需服务端代理上传，请先在桌面客户端登录账号",
      "en": "⚠️ Tip: No login token detected; please sign in on the desktop app first for server proxy uploads",
      "ja": "⚠️ ヒント: ログイントークンがありません。サーバープロキシアップロードを行うには先にログインしてください",
      "ko": "⚠️ 팁: 로그인 토큰이 감지되지 않았습니다. 서버 프록시 업로드를 위해 먼저 데스크톱 앱에서 로그인하세요",
      "vi": "⚠️ Mẹo: Chưa phát hiện Token đăng nhập; vui lòng đăng nhập trên ứng dụng máy tính để tải qua proxy máy chủ",
      "th": "⚠️ คำแนะนำ: ไม่พบโทเค็นเข้าสู่ระบบ กรุณาเข้าสู่ระบบในแอปเดสก์ท็อปก่อนเพื่ออัปโหลดผ่านพร็อกซี",
      "id": "⚠️ Tips: Token login tidak terdeteksi; silakan masuk di aplikasi desktop terlebih dahulu untuk unggahan proksi",
      "es": "⚠️ Consejo: No se detectó token; inicie sesión primero en la app de escritorio para subidas por proxy",
      "fr": "⚠️ Astuce : Aucun jeton détecté ; connectez-vous d'abord sur l'application bureau pour le téléversement proxy",
      "pt": "⚠️ Dica: Nenhum token detectado; faça login no app desktop primeiro para uploads via proxy",
      "de": "⚠️ Hinweis: Kein Login-Token erkannt; bitte zuerst in der Desktop-App anmelden",
      "it": "⚠️ Suggerimento: Nessun token rilevato; accedi prima nell'app desktop per il caricamento proxy",
      "ru": "⚠️ Совет: Токен не найден; войдите в настольном приложении для загрузки через прокси",
      "tr": "⚠️ İpucu: Giriş belirteci bulunamadı; sunucu proxy yüklemesi için önce masaüstü uygulamasında oturum açın",
    }
  },
  {
    regex: /✅\s*任务 \[(.*?)\] 已由服务端原子锁定为「正在渲染」，开始本地渲染\.\.\./g,
    translations: {
      "zh": "✅ 任务 [$1] 已由服务端原子锁定为「正在渲染」，开始本地渲染...",
      "en": "✅ Task [$1] atomically locked as \"rendering\" by server, starting local render...",
      "ja": "✅ タスク [$1] がサーバーにより「レンダリング中」としてロックされました。ローカルレンダリングを開始...",
      "ko": "✅ 작업 [$1]이(가) 서버에 의해 '렌더링 중'으로 원자적 잠금됨, 로컬 렌더링 시작...",
      "vi": "✅ Tác vụ [$1] đã được máy chủ khóa sang \"đang kết xuất\", bắt đầu kết xuất cục bộ...",
      "th": "✅ งาน [$1] ถูกล็อกสถานะเป็น \"กำลังเรนเดอร์\" โดยเซิร์ฟเวอร์แล้ว กำลังเริ่มเรนเดอร์ในเครื่อง...",
      "id": "✅ Tugas [$1] dikunci secara atomik sebagai \"rendering\" oleh server, memulai render lokal...",
      "es": "✅ Tarea [$1] bloqueada como \"renderizando\" por el servidor, iniciando renderizado local...",
      "fr": "✅ Tâche [$1] verrouillée comme « rendu en cours » par le serveur, démarrage du rendu local...",
      "pt": "✅ Tarefa [$1] bloqueada atomicamente como \"renderizando\" pelo servidor, iniciando render local...",
      "de": "✅ Aufgabe [$1] atomar als \"rendering\" vom Server gesperrt, starte lokales Rendering...",
      "it": "✅ Attività [$1] bloccata come \"rendering\" dal server, avvio rendering locale...",
      "ru": "✅ Задача [$1] атомарно переведена сервером в «рендеринг», запуск локального рендеринга...",
      "tr": "✅ Görev [$1] sunucu tarafından atomik olarak \"işleniyor\" şeklinde kilitlendi, yerel işleme başlatılıyor...",
    }
  },
  {
    regex: /📥\s*正在预下载并校验核心素材 \(音频\/图片\/文字\)\.\.\./g,
    translations: {
      "zh": "📥 正在预下载并校验核心素材 (音频/图片/文字)...",
      "en": "📥 Pre-downloading and verifying core assets (audio/images/text)...",
      "ja": "📥 コア素材 (音声/画像/テキスト) を事前ダウンロード・検証中...",
      "ko": "📥 핵심 에셋(오디오/이미지/텍스트) 사전 다운로드 및 검증 중...",
      "vi": "📥 Đang tải trước và xác minh tài nguyên cốt lõi (âm thanh/hình ảnh/văn bản)...",
      "th": "📥 กำลังดาวน์โหลดล่วงหน้าและตรวจสอบทรัพยากรหลัก (เสียง/รูปภาพ/ข้อความ)...",
      "id": "📥 Mengunduh awal dan memverifikasi aset inti (audio/gambar/teks)...",
      "es": "📥 Predescargando y verificando recursos principales (audio/imágenes/texto)...",
      "fr": "📥 Pré-téléchargement et vérification des ressources principales (audio/images/texte)...",
      "pt": "📥 Pré-baixando e verificando recursos principais (áudio/imagens/texto)...",
      "de": "📥 Lade Kern-Assets (Audio/Bilder/Text) vorab herunter und prüfe sie...",
      "it": "📥 Pre-download e verifica delle risorse principali (audio/immagini/testo)...",
      "ru": "📥 Предзагрузка и проверка основных ресурсов (аудио/изображения/текст)...",
      "tr": "📥 Temel varlıklar (ses/görsel/metin) önceden indiriliyor ve doğrulanıyor...",
    }
  },
  {
    regex: /❌\s*素材缺失:\s*未能获取到有效的文字段落数据 \(segments 为空\)，拦截渲染以保护质量。/g,
    translations: {
      "zh": "❌ 素材缺失: 未能获取到有效的文字段落数据 (segments 为空)，拦截渲染以保护质量。",
      "en": "❌ Missing assets: unable to obtain valid transcript segments (segments is empty), render aborted to protect quality.",
      "ja": "❌ 素材不足: 有効な字幕セグメントを取得できません (segments が空)。品質保護のためレンダリングを中止します。",
      "ko": "❌ 에셋 누락: 유효한 텍스트 세그먼트를 가져오지 못했습니다 (segments 비어 있음). 품질 보호를 위해 렌더링을 중단합니다.",
      "vi": "❌ Thiếu tài nguyên: không lấy được dữ liệu phân đoạn chữ hợp lệ (segments trống), hủy kết xuất để bảo vệ chất lượng.",
      "th": "❌ ขาดทรัพยากร: ไม่พบข้อมูลช่วงข้อความที่ถูกต้อง (segments ว่าง) ยกเลิกการเรนเดอร์เพื่อรักษาคุณภาพ",
      "id": "❌ Aset hilang: gagal mendapatkan segmen teks yang valid (segments kosong), render dibatalkan.",
      "es": "❌ Faltan recursos: no se obtuvieron segmentos de texto válidos (segments vacío), renderizado cancelado.",
      "fr": "❌ Ressources manquantes : impossible d'obtenir les segments de texte valides (segments vide), rendu annulé.",
      "pt": "❌ Recursos ausentes: falha ao obter segmentos de texto válidos (segments vazio), renderização cancelada.",
      "de": "❌ Fehlende Assets: keine gültigen Textsegmente erhalten (segments leer), Rendering abgebrochen.",
      "it": "❌ Risorse mancanti: impossibile ottenere segmenti di testo validi (segments vuoto), rendering annullato.",
      "ru": "❌ Отсутствуют ресурсы: нет корректных текстовых сегментов (segments пуст), рендеринг отменен.",
      "tr": "❌ Eksik varlık: geçerli metin bölümleri alınamadı (segments boş), kaliteyi korumak için işleme durduruldu.",
    }
  },
  {
    regex: /❌\s*音频素材准备失败:\s*无法下载或音频文件无效 \((.*?)\)/g,
    translations: {
      "zh": "❌ 音频素材准备失败: 无法下载或音频文件无效 ($1)",
      "en": "❌ Audio asset preparation failed: unable to download or invalid audio file ($1)",
      "ja": "❌ 音声素材の準備に失敗しました: ダウンロード不可または無効なファイル ($1)",
      "ko": "❌ 오디오 에셋 준비 실패: 다운로드 실패 또는 잘못된 오디오 파일 ($1)",
      "vi": "❌ Chuẩn bị tệp âm thanh thất bại: không thể tải xuống hoặc tệp không hợp lệ ($1)",
      "th": "❌ เตรียมไฟล์เสียงล้มเหลว: ไม่สามารถดาวน์โหลดหรือไฟล์ไม่ถูกต้อง ($1)",
      "id": "❌ Persiapan aset audio gagal: tidak dapat diunduh atau berkas tidak valid ($1)",
      "es": "❌ Error al preparar audio: no se pudo descargar o archivo no válido ($1)",
      "fr": "❌ Échec de préparation audio : téléchargement impossible ou fichier invalide ($1)",
      "pt": "❌ Falha ao preparar áudio: erro ao baixar ou arquivo inválido ($1)",
      "de": "❌ Vorbereitung der Audiodatei fehlgeschlagen: ungültig oder Download-Fehler ($1)",
      "it": "❌ Preparazione audio non riuscita: download fallito o file non valido ($1)",
      "ru": "❌ Ошибка подготовки аудио: не удалось скачать или файл поврежден ($1)",
      "tr": "❌ Ses varlığı hazırlama başarısız: indirilemedi veya geçersiz dosya ($1)",
    }
  },
  {
    regex: /溯源共享来源专辑接口请求异常:\s*(.*)/g,
    translations: {
      "zh": "溯源共享来源专辑接口请求异常: $1",
      "en": "Failed to query shared source album API: $1",
      "ja": "共有元アルバム照会 API リクエストエラー: $1",
      "ko": "공유 원본 앨범 조회 API 요청 오류: $1",
      "vi": "Lỗi yêu cầu API truy tìm album chia sẻ gốc: $1",
      "th": "เกิดข้อผิดพลาดในการเรียก API ค้นหาอัลบั้มต้นฉบับที่แชร์: $1",
      "id": "Kesalahan permintaan API pelacakan album sumber bersama: $1",
      "es": "Error en la solicitud de API del álbum compartido de origen: $1",
      "fr": "Erreur de requête API vers l'album partagé source : $1",
      "pt": "Erro na requisição à API do álbum compartilhado de origem: $1",
      "de": "Fehler bei der API-Anfrage für geteiltes Quellalbum: $1",
      "it": "Errore nella richiesta API per l'album condiviso sorgente: $1",
      "ru": "Ошибка запроса API исходного общего альбома: $1",
      "tr": "Paylaşılan kaynak albüm API isteği hatası: $1",
    }
  },
  {
    regex: /❌\s*图片素材准备失败:\s*01\.png 或 02\.png 无法下载或损坏，拦截渲染。/g,
    translations: {
      "zh": "❌ 图片素材准备失败: 01.png 或 02.png 无法下载或损坏，拦截渲染。",
      "en": "❌ Image asset preparation failed: 01.png or 02.png missing/corrupted, aborting render.",
      "ja": "❌ 画像素材の準備に失敗しました: 01.png または 02.png が取得できないか破損しています。",
      "ko": "❌ 이미지 에셋 준비 실패: 01.png 또는 02.png를 다운로드할 수 없거나 손상되어 렌더링을 중단합니다.",
      "vi": "❌ Chuẩn bị hình ảnh thất bại: 01.png hoặc 02.png không tải được hoặc bị hỏng, hủy kết xuất.",
      "th": "❌ เตรียมไฟล์รูปภาพล้มเหลว: 01.png หรือ 02.png ดาวน์โหลดไม่ได้หรือเสียหาย ยกเลิกการเรนเดอร์",
      "id": "❌ Persiapan gambar gagal: 01.png atau 02.png gagal diunduh atau rusak, render dibatalkan.",
      "es": "❌ Error al preparar imágenes: no se pudo descargar 01.png o 02.png, renderizado cancelado.",
      "fr": "❌ Échec de préparation des images : 01.png ou 02.png introuvable ou corrompu, rendu annulé.",
      "pt": "❌ Falha ao preparar imagens: 01.png ou 02.png indisponível ou corrompido, render cancelado.",
      "de": "❌ Bildvorbereitung fehlgeschlagen: 01.png oder 02.png defekt, Rendering abgebrochen.",
      "it": "❌ Preparazione immagini non riuscita: 01.png o 02.png danneggiato, rendering annullato.",
      "ru": "❌ Ошибка подготовки изображений: 01.png или 02.png недоступны, рендеринг отменен.",
      "tr": "❌ Görsel varlık hazırlama başarısız: 01.png veya 02.png indirilemedi/bozuk, işleme durduruldu.",
    }
  },
  {
    regex: /⚠️\s*本地图片转 Base64 失败，降级使用远程 URL:\s*(.*)/g,
    translations: {
      "zh": "⚠️ 本地图片转 Base64 失败，降级使用远程 URL: $1",
      "en": "⚠️ Local image Base64 conversion failed, falling back to remote URL: $1",
      "ja": "⚠️ ローカル画像の Base64 変換に失敗しました。リモート URL にフォールバックします: $1",
      "ko": "⚠️ 로컬 이미지 Base64 변환 실패, 원격 URL로 대체합니다: $1",
      "vi": "⚠️ Chuyển ảnh cục bộ sang Base64 thất bại, dùng lại URL từ xa: $1",
      "th": "⚠️ แปลงรูปภาพเป็น Base64 ล้มเหลว เปลี่ยนไปใช้ URL ระยะไกลแทน: $1",
      "id": "⚠️ Konversi Base64 gambar lokal gagal, beralih ke URL jarak jauh: $1",
      "es": "⚠️ Error al convertir imagen local a Base64, usando URL remota: $1",
      "fr": "⚠️ Échec de conversion Base64 de l'image locale, repli sur l'URL distante : $1",
      "pt": "⚠️ Falha ao converter imagem local para Base64, usando URL remota: $1",
      "de": "⚠️ Lokale Base64-Bildkonvertierung fehlgeschlagen, weiche auf Remote-URL aus: $1",
      "it": "⚠️ Conversione Base64 immagine locale non riuscita, uso URL remoto: $1",
      "ru": "⚠️ Ошибка конвертации локального фото в Base64, возврат к URL: $1",
      "tr": "⚠️ Yerel görsel Base64 dönüştürme başarısız, uzak URL kullanılıyor: $1",
    }
  },
  {
    regex: /✅\s*核心素材全部就绪:\s*采用 meta\.duration_en 视频时长 ([\d.]+)s \((\d+) 帧\)/g,
    translations: {
      "zh": "✅ 核心素材全部就绪: 采用 meta.duration_en 视频时长 $1s ($2 帧)",
      "en": "✅ Core assets ready: video duration from meta.duration_en is $1s ($2 frames)",
      "ja": "✅ コア素材の準備完了: 動画長 $1s ($2 フレーム, meta.duration_en 基準)",
      "ko": "✅ 핵심 에셋 준비 완료: 비디오 길이 $1s ($2 프레임, meta.duration_en)",
      "vi": "✅ Tài nguyên cốt lõi đã sẵn sàng: thời lượng $1s ($2 khung hình)",
      "th": "✅ ทรัพยากรหลักพร้อมทั้งหมด: ความยาววิดีโอ $1 วินาที ($2 เฟรม)",
      "id": "✅ Aset inti siap: durasi video $1s ($2 bingkai)",
      "es": "✅ Recursos listos: duración del video $1s ($2 cuadros)",
      "fr": "✅ Ressources prêtes : durée de la vidéo $1s ($2 images)",
      "pt": "✅ Recursos prontos: duração do vídeo $1s ($2 quadros)",
      "de": "✅ Kern-Assets bereit: Videodauer $1s ($2 Frames)",
      "it": "✅ Risorse pronte: durata video $1s ($2 fotogrammi)",
      "ru": "✅ Основные ресурсы готовы: длительность $1с ($2 кадров)",
      "tr": "✅ Temel varlıklar hazır: video süresi $1sn ($2 kare)",
    }
  },
  {
    regex: /❌\s*【(.*?)】渲染失败:\s*(.*)/g,
    translations: {
      "zh": "❌ 【$1】渲染失败: $2",
      "en": "❌ [$1] render failed: $2",
      "ja": "❌ 【$1】レンダリング失敗: $2",
      "ko": "❌ 【$1】 렌더링 실패: $2",
      "vi": "❌ [$1] kết xuất thất bại: $2",
      "th": "❌ [$1] การเรนเดอร์ล้มเหลว: $2",
      "id": "❌ [$1] render gagal: $2",
      "es": "❌ [$1] error al renderizar: $2",
      "fr": "❌ [$1] échec du rendu : $2",
      "pt": "❌ [$1] falha na renderização: $2",
      "de": "❌ [$1] Rendering fehlgeschlagen: $2",
      "it": "❌ [$1] rendering non riuscito: $2",
      "ru": "❌ [$1] ошибка рендеринга: $2",
      "tr": "❌ [$1] işleme başarısız: $2",
    }
  },
  {
    regex: /❌\s*【(.*?)】渲染流程完成但未在本地找到目标 MP4 文件:\s*(.*)/g,
    translations: {
      "zh": "❌ 【$1】渲染流程完成但未在本地找到目标 MP4 文件: $2",
      "en": "❌ [$1] render finished but local output MP4 not found: $2",
      "ja": "❌ 【$1】レンダリングは完了しましたが MP4 ファイルが見つかりません: $2",
      "ko": "❌ 【$1】 렌더링이 완료되었으나 로컬 MP4 파일을 찾을 수 없습니다: $2",
      "vi": "❌ [$1] kết xuất xong nhưng không tìm thấy tệp MP4 cục bộ: $2",
      "th": "❌ [$1] เรนเดอร์เสร็จแล้วแต่ไม่พบไฟล์ MP4 ในเครื่อง: $2",
      "id": "❌ [$1] render selesai tetapi berkas MP4 lokal tidak ditemukan: $2",
      "es": "❌ [$1] renderizado finalizado pero no se encontró el MP4 local: $2",
      "fr": "❌ [$1] rendu terminé mais fichier MP4 local introuvable : $2",
      "pt": "❌ [$1] renderização concluída, mas MP4 local não encontrado: $2",
      "de": "❌ [$1] Rendering fertig, aber lokale MP4-Datei fehlt: $2",
      "it": "❌ [$1] rendering completato ma file MP4 locale non trovato: $2",
      "ru": "❌ [$1] рендеринг завершен, но локальный MP4 не найден: $2",
      "tr": "❌ [$1] işleme tamamlandı ancak yerel MP4 dosyası bulunamadı: $2",
    }
  },
  {
    regex: /🎵\s*【(.*?)】正在对音频轨做微小变调 \((.*?) 音分\)，人耳无感知但声学指纹差异化\.\.\./g,
    translations: {
      "zh": "🎵 【$1】正在对音频轨做微小变调 ($2 音分)，人耳无感知但声学指纹差异化...",
      "en": "🎵 [$1] Applying subtle pitch shift ($2 cents) to audio track for unique fingerprint...",
      "ja": "🎵 【$1】音声トラックに微細なピッチシフト ($2 セント) を適用中...",
      "ko": "🎵 【$1】 오디오 트랙에 미세 피치 시프트 ($2 센트) 적용 중...",
      "vi": "🎵 [$1] Đang điều chỉnh cao độ ($2 cents) cho dải âm thanh...",
      "th": "🎵 [$1] กำลังปรับระดับเสียงแทร็กเสียง ($2 เซนต์)...",
      "id": "🎵 [$1] Menerapkan pitch shift halus ($2 sen) pada trek audio...",
      "es": "🎵 [$1] Aplicando cambio sutil de tono ($2 cents) a la pista de audio...",
      "fr": "🎵 [$1] Application d'un léger changement de hauteur ($2 cents) à la piste audio...",
      "pt": "🎵 [$1] Aplicando alteração sutil de tom ($2 cents) na faixa de áudio...",
      "de": "🎵 [$1] Subtile Tonhöhenänderung ($2 Cents) auf die Tonspur anwenden...",
      "it": "🎵 [$1] Applicazione cambio tonalità ($2 cents) alla traccia audio...",
      "ru": "🎵 [$1] Применение питч-шифта ($2 центов) к аудиодорожке...",
      "tr": "🎵 [$1] Ses parçasına ince ton kaydırma ($2 cent) uygulanıyor...",
    }
  },
  {
    regex: /✅\s*【(.*?)】音频变调处理完成 \((.*?) 音分\)/g,
    translations: {
      "zh": "✅ 【$1】音频变调处理完成 ($2 音分)",
      "en": "✅ [$1] Audio pitch shift completed ($2 cents)",
      "ja": "✅ 【$1】音声ピッチシフト完了 ($2 セント)",
      "ko": "✅ 【$1】 오디오 피치 시프트 완료 ($2 센트)",
      "vi": "✅ [$1] Điều chỉnh cao độ âm thanh hoàn tất ($2 cents)",
      "th": "✅ [$1] ปรับระดับเสียงเสร็จสมบูรณ์ ($2 เซนต์)",
      "id": "✅ [$1] Pitch shift audio selesai ($2 sen)",
      "es": "✅ [$1] Cambio de tono completado ($2 cents)",
      "fr": "✅ [$1] Changement de hauteur audio terminé ($2 cents)",
      "pt": "✅ [$1] Alteração de tom concluída ($2 cents)",
      "de": "✅ [$1] Tonhöhenänderung abgeschlossen ($2 Cents)",
      "it": "✅ [$1] Cambio tonalità audio completato ($2 cents)",
      "ru": "✅ [$1] Питч-шифт аудио выполнен ($2 центов)",
      "tr": "✅ [$1] Ses ton kaydırma tamamlandı ($2 cent)",
    }
  },
  {
    regex: /⚠️\s*【(.*?)】音频变调处理失败，将使用未变调版本继续上传/g,
    translations: {
      "zh": "⚠️ 【$1】音频变调处理失败，将使用未变调版本继续上传",
      "en": "⚠️ [$1] Audio pitch shift failed, continuing upload with original audio",
      "ja": "⚠️ 【$1】音声ピッチシフトに失敗しました。元の音声でアップロードを続行します",
      "ko": "⚠️ 【$1】 오디오 피치 시프트 실패, 원본 오디오로 계속 업로드합니다",
      "vi": "⚠️ [$1] Điều chỉnh cao độ thất bại, tiếp tục tải lên bản gốc",
      "th": "⚠️ [$1] ปรับระดับเสียงล้มเหลว จะอัปโหลดเวอร์ชันต้นฉบับแทน",
      "id": "⚠️ [$1] Pitch shift gagal, melanjutkan unggahan dengan audio asli",
      "es": "⚠️ [$1] Falló el cambio de tono, continuando con el audio original",
      "fr": "⚠️ [$1] Échec du changement de hauteur, poursuite avec l'audio d'origine",
      "pt": "⚠️ [$1] Falha na alteração de tom, continuando upload com áudio original",
      "de": "⚠️ [$1] Tonhöhenänderung fehlgeschlagen, lade Original-Audio hoch",
      "it": "⚠️ [$1] Cambio tonalità fallito, continuo con l'audio originale",
      "ru": "⚠️ [$1] Ошибка питч-шифта, загрузка исходной дорожки",
      "tr": "⚠️ [$1] Ses ton kaydırma başarısız, orijinal ses ile yüklemeye devam ediliyor",
    }
  },
  {
    regex: /📤\s*服务端代理上传【(.*?)】:\s*(.*?)\s*\((.*?) MB\)\.\.\./g,
    translations: {
      "zh": "📤 服务端代理上传【$1】: $2 ($3 MB)...",
      "en": "📤 Server proxy upload [$1]: $2 ($3 MB)...",
      "ja": "📤 サーバープロキシアップロード【$1】: $2 ($3 MB)...",
      "ko": "📤 서버 프록시 업로드【$1】: $2 ($3 MB)...",
      "vi": "📤 Tải lên qua proxy máy chủ [$1]: $2 ($3 MB)...",
      "th": "📤 อัปโหลดผ่านพร็อกซีเซิร์ฟเวอร์ [$1]: $2 ($3 MB)...",
      "id": "📤 Unggah proksi server [$1]: $2 ($3 MB)...",
      "es": "📤 Subida proxy [$1]: $2 ($3 MB)...",
      "fr": "📤 Téléversement proxy [$1] : $2 ($3 Mo)...",
      "pt": "📤 Upload proxy [$1]: $2 ($3 MB)...",
      "de": "📤 Server-Proxy-Upload [$1]: $2 ($3 MB)...",
      "it": "📤 Caricamento proxy [$1]: $2 ($3 MB)...",
      "ru": "📤 Загрузка через прокси [$1]: $2 ($3 МБ)...",
      "tr": "📤 Sunucu proxy yüklemesi [$1]: $2 ($3 MB)...",
    }
  },
  {
    regex: /📤\s*本地直传上传【(.*?)】:\s*(.*?)\.\.\./g,
    translations: {
      "zh": "📤 本地直传上传【$1】: $2...",
      "en": "📤 Local direct R2 upload [$1]: $2...",
      "ja": "📤 ローカル R2 直接アップロード【$1】: $2...",
      "ko": "📤 로컬 R2 직접 업로드【$1】: $2...",
      "vi": "📤 Tải trực tiếp R2 [$1]: $2...",
      "th": "📤 อัปโหลดตรงไปยัง R2 [$1]: $2...",
      "id": "📤 Unggah langsung lokal R2 [$1]: $2...",
      "es": "📤 Subida directa local R2 [$1]: $2...",
      "fr": "📤 Téléversement direct R2 [$1] : $2...",
      "pt": "📤 Upload direto R2 [$1]: $2...",
      "de": "📤 Direkter R2-Upload [$1]: $2...",
      "it": "📤 Caricamento diretto R2 [$1]: $2...",
      "ru": "📤 Прямая загрузка в R2 [$1]: $2...",
      "tr": "📤 Doğrudan yerel R2 yüklemesi [$1]: $2...",
    }
  },
  {
    regex: /⚠️\s*任务 \[(.*?)\] 视频已上传成功，但状态回写遇到网络波动，请人工核查/g,
    translations: {
      "zh": "⚠️ 任务 [$1] 视频已上传成功，但状态回写遇到网络波动，请人工核查",
      "en": "⚠️ Task [$1] video uploaded successfully, but status update failed due to network fluctuation; please verify",
      "ja": "⚠️ タスク [$1] 動画のアップロードは成功しましたが、ステータス同期に失敗しました。ご確認ください",
      "ko": "⚠️ 작업 [$1] 비디오 업로드는 성공했으나 네트워크 오류로 상태 업데이트에 실패했습니다",
      "vi": "⚠️ Tác vụ [$1] đã tải video lên thành công nhưng cập nhật trạng thái gặp lỗi mạng",
      "th": "⚠️ งาน [$1] อัปโหลดวิดีโอสำเร็จแล้ว แต่อัปเดตสถานะไม่สำเร็จเนื่องจากปัญหาเครือข่าย",
      "id": "⚠️ Tugas [$1] video berhasil diunggah, tetapi pembaruan status gagal karena gangguan jaringan",
      "es": "⚠️ Tarea [$1] video subido, pero falló la actualización de estado por inestabilidad de red",
      "fr": "⚠️ Tâche [$1] vidéo téléversée, mais échec de mise à jour du statut suite à une erreur réseau",
      "pt": "⚠️ Tarefa [$1] vídeo enviado, mas falha ao atualizar status devido à rede",
      "de": "⚠️ Aufgabe [$1] Video hochgeladen, aber Status-Update wegen Netzwerkfehler fehlgeschlagen",
      "it": "⚠️ Attività [$1] video caricato, ma aggiornamento stato non riuscito per errore di rete",
      "ru": "⚠️ Задача [$1] видео загружено, но обновление статуса не удалось из-за сбоя сети",
      "tr": "⚠️ Görev [$1] video yüklendi ancak ağ sorunu nedeniyle durum güncellenemedi",
    }
  },
  {
    regex: /❌\s*视频上传或回写状态失败:\s*(.*)/g,
    translations: {
      "zh": "❌ 视频上传或回写状态失败: $1",
      "en": "❌ Video upload or status sync failed: $1",
      "ja": "❌ 動画のアップロードまたは状態更新に失敗しました: $1",
      "ko": "❌ 비디오 업로드 또는 상태 업데이트 실패: $1",
      "vi": "❌ Tải video lên hoặc cập nhật trạng thái thất bại: $1",
      "th": "❌ อัปโหลดวิดีโอหรืออัปเดตสถานะล้มเหลว: $1",
      "id": "❌ Gagal mengunggah video atau memperbarui status: $1",
      "es": "❌ Error al subir video o actualizar estado: $1",
      "fr": "❌ Échec du téléversement ou de la mise à jour du statut : $1",
      "pt": "❌ Falha ao enviar vídeo ou atualizar status: $1",
      "de": "❌ Video-Upload oder Status-Synchronisierung fehlgeschlagen: $1",
      "it": "❌ Caricamento video o aggiornamento stato non riuscito: $1",
      "ru": "❌ Ошибка загрузки видео или обновления статуса: $1",
      "tr": "❌ Video yükleme veya durum güncelleme başarısız: $1",
    }
  },
  {
    regex: /无法建立 SSE 连接 \(HTTP (\d+)\)/g,
    translations: {
      "zh": "无法建立 SSE 连接 (HTTP $1)",
      "en": "Failed to establish SSE connection (HTTP $1)",
      "ja": "SSE 接続を確立できません (HTTP $1)",
      "ko": "SSE 연결 수립 실패 (HTTP $1)",
      "vi": "Không thể thiết lập kết nối SSE (HTTP $1)",
      "th": "ไม่สามารถสร้างการเชื่อมต่อ SSE ได้ (HTTP $1)",
      "id": "Gagal membuat koneksi SSE (HTTP $1)",
      "es": "No se pudo establecer conexión SSE (HTTP $1)",
      "fr": "Impossible d'établir la connexion SSE (HTTP $1)",
      "pt": "Falha ao estabelecer conexão SSE (HTTP $1)",
      "de": "SSE-Verbindung konnte nicht hergestellt werden (HTTP $1)",
      "it": "Impossibile stabilire connessione SSE (HTTP $1)",
      "ru": "Не удалось установить SSE-соединение (HTTP $1)",
      "tr": "SSE bağlantısı kurulamadı (HTTP $1)",
    }
  },
  {
    regex: /解析或抢占 \[(.*?)\] SSE 任务异常:\s*(.*)/g,
    translations: {
      "zh": "解析或抢占 [$1] SSE 任务异常: $2",
      "en": "Error parsing or claiming [$1] SSE task: $2",
      "ja": "[$1] SSE タスクの解析または取得エラー: $2",
      "ko": "[$1] SSE 작업 파싱 또는 선점 오류: $2",
      "vi": "Lỗi phân tích hoặc nhận tác vụ SSE [$1]: $2",
      "th": "เกิดข้อผิดพลาดในการแยกวิเคราะห์หรือรับงาน SSE [$1]: $2",
      "id": "Kesalahan memproses atau mengklaim tugas SSE [$1]: $2",
      "es": "Error al analizar o reclamar tarea SSE [$1]: $2",
      "fr": "Erreur lors de l'analyse ou prise de la tâche SSE [$1] : $2",
      "pt": "Erro ao processar ou reivindicar tarefa SSE [$1]: $2",
      "de": "Fehler beim Verarbeiten oder Übernehmen der [$1] SSE-Aufgabe: $2",
      "it": "Errore nell'analisi o acquisizione dell'attività SSE [$1]: $2",
      "ru": "Ошибка разбора или захвата задачи SSE [$1]: $2",
      "tr": "[$1] SSE görevini ayrıştırma veya alma hatası: $2",
    }
  },
  {
    regex: /\[(.*?)\]\s*SSE 线程异常:\s*(.*)/g,
    translations: {
      "zh": "[$1] SSE 线程异常: $2",
      "en": "[$1] SSE thread error: $2",
      "ja": "[$1] SSE スレッドエラー: $2",
      "ko": "[$1] SSE 스레드 오류: $2",
      "vi": "[$1] Lỗi luồng SSE: $2",
      "th": "[$1] ข้อผิดพลาดเธรด SSE: $2",
      "id": "[$1] Kesalahan utas SSE: $2",
      "es": "[$1] Error en hilo SSE: $2",
      "fr": "[$1] Erreur de thread SSE : $2",
      "pt": "[$1] Erro na thread SSE: $2",
      "de": "[$1] SSE-Thread-Fehler: $2",
      "it": "[$1] Errore thread SSE: $2",
      "ru": "[$1] Ошибка потока SSE: $2",
      "tr": "[$1] SSE iş parçacığı hatası: $2",
    }
  },
  {
    regex: /☁️\s*视频上传通道:\s*(.*)/g,
    translations: {
      "zh": "☁️ 视频上传通道: $1",
      "en": "☁️ Video Upload Channel: $1",
      "ja": "☁️ 動画アップロード経路: $1",
      "ko": "☁️ 비디오 업로드 채널: $1",
      "vi": "☁️ Kênh tải video lên: $1",
      "th": "☁️ ช่องทางอัปโหลดวิดีโอ: $1",
      "id": "☁️ Saluran Unggah Video: $1",
      "es": "☁️ Canal de carga de video: $1",
      "fr": "☁️ Canal de téléversement vidéo : $1",
      "pt": "☁️ Canal de upload de vídeo: $1",
      "de": "☁️ Video-Upload-Kanal: $1",
      "it": "☁️ Canale caricamento video: $1",
      "ru": "☁️ Канал загрузки видео: $1",
      "tr": "☁️ Video Yükleme Kanalı: $1",
    }
  },
  {
    regex: /🔑\s*用户会话鉴权:\s*(.*)/g,
    translations: {
      "zh": "🔑 用户会话鉴权: $1",
      "en": "🔑 Session Auth: $1",
      "ja": "🔑 セッション認証: $1",
      "ko": "🔑 사용자 세션 인증: $1",
      "vi": "🔑 Xác thực phiên: $1",
      "th": "🔑 การยืนยันตัวตนเซสชัน: $1",
      "id": "🔑 Autentikasi Sesi: $1",
      "es": "🔑 Autenticación de sesión: $1",
      "fr": "🔑 Authentification de session : $1",
      "pt": "🔑 Autenticação de sessão: $1",
      "de": "🔑 Sitzungsauthentifizierung: $1",
      "it": "🔑 Autenticazione sessione: $1",
      "ru": "🔑 Авторизация сеанса: $1",
      "tr": "🔑 Oturum Kimlik Doğrulaması: $1",
    }
  },
  {
    regex: /⚡\s*Remotion 缓存 \((.*?)\):\s*(.*)/g,
    translations: {
      "zh": "⚡ Remotion 缓存 ($1): $2",
      "en": "⚡ Remotion Cache ($1): $2",
      "ja": "⚡ Remotion キャッシュ ($1): $2",
      "ko": "⚡ Remotion 캐시 ($1): $2",
      "vi": "⚡ Bộ đệm Remotion ($1): $2",
      "th": "⚡ แคช Remotion ($1): $2",
      "id": "⚡ Cache Remotion ($1): $2",
      "es": "⚡ Caché Remotion ($1): $2",
      "fr": "⚡ Cache Remotion ($1) : $2",
      "pt": "⚡ Cache Remotion ($1): $2",
      "de": "⚡ Remotion-Cache ($1): $2",
      "it": "⚡ Cache Remotion ($1): $2",
      "ru": "⚡ Кэш Remotion ($1): $2",
      "tr": "⚡ Remotion Önbelleği ($1): $2",
    }
  },
  {
    regex: /🔁\s*运行模式:\s*(.*)/g,
    translations: {
      "zh": "🔁 运行模式: $1",
      "en": "🔁 Run Mode: $1",
      "ja": "🔁 実行モード: $1",
      "ko": "🔁 실행 모드: $1",
      "vi": "🔁 Chế độ chạy: $1",
      "th": "🔁 โหมดการทำงาน: $1",
      "id": "🔁 Mode Eksekusi: $1",
      "es": "🔁 Modo de ejecución: $1",
      "fr": "🔁 Mode d'exécution : $1",
      "pt": "🔁 Modo de execução: $1",
      "de": "🔁 Ausführungsmodus: $1",
      "it": "🔁 Modalità di esecuzione: $1",
      "ru": "🔁 Режим работы: $1",
      "tr": "🔁 Çalışma Modu: $1",
    }
  },
  // ── 短语、状态标签、模块名与服务端报错兜底规则（必须位于整句规则之后，确保 $1/$2 内部片段精确翻译）──
  {
    regex: /网络操作/g,
    translations: {
      "zh": "网络操作",
      "en": "Network operation",
      "ja": "ネットワーク操作",
      "ko": "네트워크 작업",
      "vi": "Thao tác mạng",
      "th": "การดำเนินการเครือข่าย",
      "id": "Operasi jaringan",
      "es": "Operación de red",
      "fr": "Opération réseau",
      "pt": "Operação de rede",
      "de": "Netzwerkoperation",
      "it": "Operazione di rete",
      "ru": "Сетевая операция",
      "tr": "Ağ işlemi",
    }
  },
  {
    regex: /更新状态为 (\S+)/g,
    translations: {
      "zh": "更新状态为 $1",
      "en": "update status to $1",
      "ja": "ステータスを $1 に更新",
      "ko": "상태를 $1(으)로 업데이트",
      "vi": "cập nhật trạng thái thành $1",
      "th": "อัปเดตสถานะเป็น $1",
      "id": "perbarui status ke $1",
      "es": "actualizar estado a $1",
      "fr": "mettre à jour le statut vers $1",
      "pt": "atualizar status para $1",
      "de": "Status auf $1 aktualisieren",
      "it": "aggiorna stato a $1",
      "ru": "обновление статуса до $1",
      "tr": "durumu $1 olarak güncelle",
    }
  },
  {
    regex: /服务端代理上传视频 \((.*?)\)/g,
    translations: {
      "zh": "服务端代理上传视频 ($1)",
      "en": "server proxy upload video ($1)",
      "ja": "サーバープロキシ動画アップロード ($1)",
      "ko": "서버 프록시 비디오 업로드 ($1)",
      "vi": "tải video qua proxy máy chủ ($1)",
      "th": "อัปโหลดวิดีโอผ่านพร็อกซีเซิร์ฟเวอร์ ($1)",
      "id": "unggah video proksi server ($1)",
      "es": "subida proxy de video ($1)",
      "fr": "téléversement vidéo via proxy ($1)",
      "pt": "upload proxy de vídeo ($1)",
      "de": "Server-Proxy-Video-Upload ($1)",
      "it": "caricamento proxy video ($1)",
      "ru": "загрузка видео через прокси сервера ($1)",
      "tr": "sunucu proxy video yükleme ($1)",
    }
  },
  {
    regex: /流水线接续抢单/g,
    translations: {
      "zh": "流水线接续抢单",
      "en": "Pipeline Continuous Claiming",
      "ja": "パイプライン継続タスク取得",
      "ko": "파이프라인 연속 작업 잠금",
      "vi": "Nhận tác vụ liên tục dạng đường ống",
      "th": "การรับงานต่อเนื่องแบบไปป์ไลน์",
      "id": "Pengambilan tugas berkelanjutan pipeline",
      "es": "Reclamación continua de tareas en canalización",
      "fr": "Réclamation continue des tâches en pipeline",
      "pt": "Reivindicação contínua de tarefas em pipeline",
      "de": "Kontinuierliche Pipeline-Aufgabenübernahme",
      "it": "Acquisizione continua di attività in pipeline",
      "ru": "Непрерывный захват задач конвейера",
      "tr": "Ardışık düzen sürekli görev alma",
    }
  },
  {
    regex: /⚡\s*本地直传模式 \(Local R2\)/g,
    translations: {
      "zh": "⚡ 本地直传模式 (Local R2)",
      "en": "⚡ Local Direct Upload (Local R2)",
      "ja": "⚡ ローカル直接アップロード (Local R2)",
      "ko": "⚡ 로컬 직접 업로드 모드 (Local R2)",
      "vi": "⚡ Tải trực tiếp cục bộ (Local R2)",
      "th": "⚡ อัปโหลดตรงจากเครื่อง (Local R2)",
      "id": "⚡ Unggah Langsung Lokal (Local R2)",
      "es": "⚡ Subida directa local (Local R2)",
      "fr": "⚡ Téléversement direct local (Local R2)",
      "pt": "⚡ Upload direto local (Local R2)",
      "de": "⚡ Direkter lokaler Upload (Local R2)",
      "it": "⚡ Caricamento diretto locale (Local R2)",
      "ru": "⚡ Прямая загрузка (Local R2)",
      "tr": "⚡ Yerel Doğrudan Yükleme (Local R2)",
    }
  },
  {
    regex: /🌐\s*服务端安全代理模式 \(Server R2 Proxy\)/g,
    translations: {
      "zh": "🌐 服务端安全代理模式 (Server R2 Proxy)",
      "en": "🌐 Server Secure Proxy Mode (Server R2 Proxy)",
      "ja": "🌐 サーバーセキュアプロキシ (Server R2 Proxy)",
      "ko": "🌐 서버 보안 프록시 모드 (Server R2 Proxy)",
      "vi": "🌐 Chế độ Proxy bảo mật máy chủ (Server R2 Proxy)",
      "th": "🌐 โหมดพร็อกซีเซิร์ฟเวอร์ปลอดภัย (Server R2 Proxy)",
      "id": "🌐 Mode Proksi Aman Server (Server R2 Proxy)",
      "es": "🌐 Modo Proxy Seguro del Servidor (Server R2 Proxy)",
      "fr": "🌐 Mode Proxy Sécurisé Serveur (Server R2 Proxy)",
      "pt": "🌐 Modo Proxy Seguro do Servidor (Server R2 Proxy)",
      "de": "🌐 Sicherer Server-Proxy (Server R2 Proxy)",
      "it": "🌐 Modalità Proxy Sicuro Server (Server R2 Proxy)",
      "ru": "🌐 Защищенный прокси сервера (Server R2 Proxy)",
      "tr": "🌐 Güvenli Sunucu Proxy Modu (Server R2 Proxy)",
    }
  },
  {
    regex: /✅\s*已绑定当前用户 Token \(安全会话\)/g,
    translations: {
      "zh": "✅ 已绑定当前用户 Token (安全会话)",
      "en": "✅ Bound current user token (secure session)",
      "ja": "✅ ユーザートークン連携済み (セキュアセッション)",
      "ko": "✅ 현재 사용자 토큰 바인딩됨 (보안 세션)",
      "vi": "✅ Đã gắn Token người dùng hiện tại (phiên bảo mật)",
      "th": "✅ ผูกโทเค็นผู้ใช้ปัจจุบันแล้ว (เซสชันปลอดภัย)",
      "id": "✅ Token pengguna saat ini terikat (sesi aman)",
      "es": "✅ Token de usuario vinculado (sesión segura)",
      "fr": "✅ Jeton utilisateur lié (session sécurisée)",
      "pt": "✅ Token do usuário vinculado (sessão segura)",
      "de": "✅ Benutzer-Token gebunden (sichere Sitzung)",
      "it": "✅ Token utente associato (sessione sicura)",
      "ru": "✅ Токен пользователя привязан (безопасный сеанс)",
      "tr": "✅ Geçerli kullanıcı belirteci bağlandı (güvenli oturum)",
    }
  },
  {
    regex: /⚠️\s*未传入 Token \(公共无鉴权模式\)/g,
    translations: {
      "zh": "⚠️ 未传入 Token (公共无鉴权模式)",
      "en": "⚠️ No token provided (unauthenticated public mode)",
      "ja": "⚠️ トークン未指定 (パブリック非認証モード)",
      "ko": "⚠️ 토큰 미입력 (공개 비인증 모드)",
      "vi": "⚠️ Chưa truyền Token (chế độ công khai không xác thực)",
      "th": "⚠️ ไม่ได้ส่งโทเค็น (โหมดสาธารณะไม่ยืนยันตัวตน)",
      "id": "⚠️ Token tidak diberikan (mode publik tanpa autentikasi)",
      "es": "⚠️ Sin token (modo público sin autenticar)",
      "fr": "⚠️ Aucun jeton fourni (mode public sans authentification)",
      "pt": "⚠️ Nenhum token fornecido (modo público não autenticado)",
      "de": "⚠️ Kein Token übergeben (nicht authentifiziert)",
      "it": "⚠️ Nessun token fornito (modalità pubblica non autenticata)",
      "ru": "⚠️ Токен не передан (без авторизации)",
      "tr": "⚠️ Belirteç verilmedi (kimlik doğrulamasız genel mod)",
    }
  },
  {
    regex: /✅\s*已就绪 \(秒级免打包\)/g,
    translations: {
      "zh": "✅ 已就绪 (秒级免打包)",
      "en": "✅ Ready (instant, no rebundling)",
      "ja": "✅ 準備完了 (再バンドル不要)",
      "ko": "✅ 준비됨 (즉시 실행)",
      "vi": "✅ Đã sẵn sàng (không cần đóng gói lại)",
      "th": "✅ พร้อมใช้งาน (ไม่ต้องแพ็กใหม่)",
      "id": "✅ Siap (instan tanpa bundling)",
      "es": "✅ Listo (instantáneo)",
      "fr": "✅ Prêt (instantané sans recompilation)",
      "pt": "✅ Pronto (instantâneo)",
      "de": "✅ Bereit (Sofortstart)",
      "it": "✅ Pronto (istantaneo)",
      "ru": "✅ Готово (без пересборки)",
      "tr": "✅ Hazır (anında)",
    }
  },
  {
    regex: /⏳\s*首次任务自动固化/g,
    translations: {
      "zh": "⏳ 首次任务自动固化",
      "en": "⏳ Auto-initialized on first task",
      "ja": "⏳ 初回タスク時に自動構築",
      "ko": "⏳ 첫 번째 작업 시 자동 초기화",
      "vi": "⏳ Tự động khởi tạo ở tác vụ đầu tiên",
      "th": "⏳ สร้างอัตโนมัติในงานแรก",
      "id": "⏳ Inisialisasi otomatis pada tugas pertama",
      "es": "⏳ Se inicializará en la primera tarea",
      "fr": "⏳ Initialisation auto à la première tâche",
      "pt": "⏳ Inicializado automaticamente na primeira tarefa",
      "de": "⏳ Wird bei der ersten Aufgabe initialisiert",
      "it": "⏳ Inizializzato alla prima attività",
      "ru": "⏳ Инициализация при первой задаче",
      "tr": "⏳ İlk görevde otomatik hazırlanır",
    }
  },
  {
    regex: /单次执行 \(--once\)/g,
    translations: {
      "zh": "单次执行 (--once)",
      "en": "Single run (--once)",
      "ja": "単一実行 (--once)",
      "ko": "단일 실행 (--once)",
      "vi": "Chạy một lần (--once)",
      "th": "ทำงานครั้งเดียว (--once)",
      "id": "Sekali jalan (--once)",
      "es": "Ejecución única (--once)",
      "fr": "Exécution unique (--once)",
      "pt": "Execução única (--once)",
      "de": "Einzellauf (--once)",
      "it": "Esecuzione singola (--once)",
      "ru": "Однократный запуск (--once)",
      "tr": "Tek çalıştırma (--once)",
    }
  },
  {
    regex: /后台守护监听/g,
    translations: {
      "zh": "后台守护监听",
      "en": "Background Daemon Listener",
      "ja": "バックグラウンド常駐監視",
      "ko": "백그라운드 데몬 리스너",
      "vi": "Lắng nghe nền liên tục",
      "th": "ตัวฟังเบื้องหลังต่อเนื่อง",
      "id": "Daemon Latar Belakang",
      "es": "Demonio en segundo plano",
      "fr": "Démon d'écoute en arrière-plan",
      "pt": "Daemon em segundo plano",
      "de": "Hintergrund-Daemon-Listener",
      "it": "Daemon in background",
      "ru": "Фоновый демон",
      "tr": "Arka Plan Dinleyicisi",
    }
  },
  {
    regex: /\[未知\]/g,
    translations: {
      "zh": "[未知]",
      "en": "[Unknown]",
      "ja": "[不明]",
      "ko": "[알 수 없음]",
      "vi": "[Không rõ]",
      "th": "[ไม่ทราบ]",
      "id": "[Tidak diketahui]",
      "es": "[Desconocido]",
      "fr": "[Inconnu]",
      "pt": "[Desconhecido]",
      "de": "[Unbekannt]",
      "it": "[Sconosciuto]",
      "ru": "[Неизвестно]",
      "tr": "[Bilinmiyor]",
    }
  },
  {
    regex: /\[源目录\]/g,
    translations: {
      "zh": "[源目录]",
      "en": "[Source Dir]",
      "ja": "[元ディレクトリ]",
      "ko": "[원본 디렉터리]",
      "vi": "[Thư mục nguồn]",
      "th": "[ไดเรกทอรีต้นทาง]",
      "id": "[Direktori sumber]",
      "es": "[Directorio origen]",
      "fr": "[Répertoire source]",
      "pt": "[Diretório de origem]",
      "de": "[Quellverzeichnis]",
      "it": "[Directory sorgente]",
      "ru": "[Исходный каталог]",
      "tr": "[Kaynak Dizin]",
    }
  },
  {
    regex: /中文字幕/g,
    translations: {
      "zh": "中文字幕",
      "en": "Chinese Subtitles",
      "ja": "中国語字幕",
      "ko": "중국어 자막",
      "vi": "Phụ đề tiếng Trung",
      "th": "ซับไตเติลภาษาจีน",
      "id": "Subtitel Bahasa Mandarin",
      "es": "Subtítulos en chino",
      "fr": "Sous-titres chinois",
      "pt": "Legendas em chinês",
      "de": "Chinesische Untertitel",
      "it": "Sottotitoli in cinese",
      "ru": "Китайские субтитры",
      "tr": "Çince Altyazı",
    }
  },
  {
    regex: /纯英文/g,
    translations: {
      "zh": "纯英文",
      "en": "English Only",
      "ja": "英語のみ",
      "ko": "영어 전용",
      "vi": "Chỉ tiếng Anh",
      "th": "ภาษาอังกฤษเท่านั้น",
      "id": "Hanya Bahasa Inggris",
      "es": "Solo inglés",
      "fr": "Anglais uniquement",
      "pt": "Apenas inglês",
      "de": "Nur Englisch",
      "it": "Solo inglese",
      "ru": "Только английский",
      "tr": "Sadece İngilizce",
    }
  },
  {
    regex: /日文字幕/g,
    translations: {
      "zh": "日文字幕",
      "en": "Japanese Subtitles",
      "ja": "日本語字幕",
      "ko": "일본어 자막",
      "vi": "Phụ đề tiếng Nhật",
      "th": "ซับไตเติลภาษาญี่ปุ่น",
      "id": "Subtitel Bahasa Jepang",
      "es": "Subtítulos en japonés",
      "fr": "Sous-titres japonais",
      "pt": "Legendas em japonês",
      "de": "Japanische Untertitel",
      "it": "Sottotitoli in giapponese",
      "ru": "Японские субтитры",
      "tr": "Japonca Altyazı",
    }
  },
  {
    regex: /韩文字幕/g,
    translations: {
      "zh": "韩文字幕",
      "en": "Korean Subtitles",
      "ja": "韓国語字幕",
      "ko": "한국어 자막",
      "vi": "Phụ đề tiếng Hàn",
      "th": "ซับไตเติลเกาหลี",
      "id": "Subtitel Bahasa Korea",
      "es": "Subtítulos en coreano",
      "fr": "Sous-titres coréens",
      "pt": "Legendas em coreano",
      "de": "Koreanische Untertitel",
      "it": "Sottotitoli in coreano",
      "ru": "Корейские субтитры",
      "tr": "Korece Altyazı",
    }
  },
  {
    regex: /越南文字幕/g,
    translations: {
      "zh": "越南文字幕",
      "en": "Vietnamese Subtitles",
      "ja": "ベトナム語字幕",
      "ko": "베트남어 자막",
      "vi": "Phụ đề tiếng Việt",
      "th": "ซับไตเติลเวียดนาม",
      "id": "Subtitel Bahasa Vietnam",
      "es": "Subtítulos en vietnamita",
      "fr": "Sous-titres vietnamiens",
      "pt": "Legendas em vietnamita",
      "de": "Vietnamesische Untertitel",
      "it": "Sottotitoli in vietnamita",
      "ru": "Вьетнамские субтитры",
      "tr": "Vietnamca Altyazı",
    }
  },
  {
    regex: /泰文字幕/g,
    translations: {
      "zh": "泰文字幕",
      "en": "Thai Subtitles",
      "ja": "タイ語字幕",
      "ko": "태국어 자막",
      "vi": "Phụ đề tiếng Thái",
      "th": "ซับไตเติลไทย",
      "id": "Subtitel Bahasa Thailand",
      "es": "Subtítulos en tailandés",
      "fr": "Sous-titres thaïlandais",
      "pt": "Legendas em tailandês",
      "de": "Thailändische Untertitel",
      "it": "Sottotitoli in tailandese",
      "ru": "Тайские субтитры",
      "tr": "Tayca Altyazı",
    }
  },
  {
    regex: /印尼文字幕/g,
    translations: {
      "zh": "印尼文字幕",
      "en": "Indonesian Subtitles",
      "ja": "インドネシア語字幕",
      "ko": "인도네시아어 자막",
      "vi": "Phụ đề tiếng Indonesia",
      "th": "ซับไตเติลอินโดนีเซีย",
      "id": "Subtitel Bahasa Indonesia",
      "es": "Subtítulos en indonesio",
      "fr": "Sous-titres indonésiens",
      "pt": "Legendas em indonésio",
      "de": "Indonesische Untertitel",
      "it": "Sottotitoli in indonesiano",
      "ru": "Индонезийские субтитры",
      "tr": "Endonezce Altyazı",
    }
  },
  {
    regex: /西班牙文字幕/g,
    translations: {
      "zh": "西班牙文字幕",
      "en": "Spanish Subtitles",
      "ja": "スペイン語字幕",
      "ko": "스페인어 자막",
      "vi": "Phụ đề tiếng Tây Ban Nha",
      "th": "ซับไตเติลสเปน",
      "id": "Subtitel Bahasa Spanyol",
      "es": "Subtítulos en español",
      "fr": "Sous-titres espagnols",
      "pt": "Legendas em espanhol",
      "de": "Spanische Untertitel",
      "it": "Sottotitoli in spagnolo",
      "ru": "Испанские субтитры",
      "tr": "İspanyolca Altyazı",
    }
  },
  {
    regex: /法文字幕/g,
    translations: {
      "zh": "法文字幕",
      "en": "French Subtitles",
      "ja": "フランス語字幕",
      "ko": "프랑스어 자막",
      "vi": "Phụ đề tiếng Pháp",
      "th": "ซับไตเติลฝรั่งเศส",
      "id": "Subtitel Bahasa Prancis",
      "es": "Subtítulos en francés",
      "fr": "Sous-titres français",
      "pt": "Legendas em francês",
      "de": "Französische Untertitel",
      "it": "Sottotitoli in francese",
      "ru": "Французские субтитры",
      "tr": "Fransızca Altyazı",
    }
  },
  {
    regex: /葡萄牙文字幕/g,
    translations: {
      "zh": "葡萄牙文字幕",
      "en": "Portuguese Subtitles",
      "ja": "ポルトガル語字幕",
      "ko": "포르투갈어 자막",
      "vi": "Phụ đề tiếng Bồ Đào Nha",
      "th": "ซับไตเติลโปรตุเกส",
      "id": "Subtitel Bahasa Portugis",
      "es": "Subtítulos en portugués",
      "fr": "Sous-titres portugais",
      "pt": "Legendas em português",
      "de": "Portugiesische Untertitel",
      "it": "Sottotitoli in portoghese",
      "ru": "Португальские субтитры",
      "tr": "Portekizce Altyazı",
    }
  },
  {
    regex: /德文字幕/g,
    translations: {
      "zh": "德文字幕",
      "en": "German Subtitles",
      "ja": "ドイツ語字幕",
      "ko": "독일어 자막",
      "vi": "Phụ đề tiếng Đức",
      "th": "ซับไตเติลเยอรมัน",
      "id": "Subtitel Bahasa Jerman",
      "es": "Subtítulos en alemán",
      "fr": "Sous-titres allemands",
      "pt": "Legendas em alemão",
      "de": "Deutsche Untertitel",
      "it": "Sottotitoli in tedesco",
      "ru": "Немецкие субтитры",
      "tr": "Almanca Altyazı",
    }
  },
  {
    regex: /意大利文字幕/g,
    translations: {
      "zh": "意大利文字幕",
      "en": "Italian Subtitles",
      "ja": "イタリア語字幕",
      "ko": "이탈리아어 자막",
      "vi": "Phụ đề tiếng Ý",
      "th": "ซับไตเติลอิตาลี",
      "id": "Subtitel Bahasa Italia",
      "es": "Subtítulos en italiano",
      "fr": "Sous-titres italiens",
      "pt": "Legendas em italiano",
      "de": "Italienische Untertitel",
      "it": "Sottotitoli in italiano",
      "ru": "Итальянские субтитры",
      "tr": "İtalyanca Altyazı",
    }
  },
  {
    regex: /俄文字幕/g,
    translations: {
      "zh": "俄文字幕",
      "en": "Russian Subtitles",
      "ja": "ロシア語字幕",
      "ko": "러시아어 자막",
      "vi": "Phụ đề tiếng Nga",
      "th": "ซับไตเติลรัสเซีย",
      "id": "Subtitel Bahasa Rusia",
      "es": "Subtítulos en ruso",
      "fr": "Sous-titres russes",
      "pt": "Legendas em russo",
      "de": "Russische Untertitel",
      "it": "Sottotitoli in russo",
      "ru": "Русские субтитры",
      "tr": "Rusça Altyazı",
    }
  },
  {
    regex: /土耳其文字幕/g,
    translations: {
      "zh": "土耳其文字幕",
      "en": "Turkish Subtitles",
      "ja": "トルコ語字幕",
      "ko": "터키어 자막",
      "vi": "Phụ đề tiếng Thổ Nhĩ Kỳ",
      "th": "ซับไตเติลตุรกี",
      "id": "Subtitel Bahasa Turki",
      "es": "Subtítulos en turco",
      "fr": "Sous-titres turcs",
      "pt": "Legendas em turco",
      "de": "Türkische Untertitel",
      "it": "Sottotitoli in turco",
      "ru": "Турецкие субтитры",
      "tr": "Türkçe Altyazı",
    }
  },
  {
    regex: /孟加拉文字幕/g,
    translations: {
      "zh": "孟加拉文字幕",
      "en": "Bengali Subtitles",
      "ja": "ベンガル語字幕",
      "ko": "벵골어 자막",
      "vi": "Phụ đề tiếng Bengal",
      "th": "ซับไตเติลเบงกาลี",
      "id": "Subtitel Bahasa Bengali",
      "es": "Subtítulos en bengalí",
      "fr": "Sous-titres bengalis",
      "pt": "Legendas em bengali",
      "de": "Bengalische Untertitel",
      "it": "Sottotitoli in bengalese",
      "ru": "Бенгальские субтитры",
      "tr": "Bengalce Altyazı",
    }
  },
  {
    regex: /乌尔都文字幕/g,
    translations: {
      "zh": "乌尔都文字幕",
      "en": "Urdu Subtitles",
      "ja": "ウルドゥー語字幕",
      "ko": "우르두어 자막",
      "vi": "Phụ đề tiếng Urdu",
      "th": "ซับไตเติลอูรดู",
      "id": "Subtitel Bahasa Urdu",
      "es": "Subtítulos en urdu",
      "fr": "Sous-titres ourdous",
      "pt": "Legendas em urdu",
      "de": "Urdu-Untertitel",
      "it": "Sottotitoli in urdu",
      "ru": "Субтитры на урду",
      "tr": "Urduca Altyazı",
    }
  },
  {
    regex: /视频任务不存在或无权访问/g,
    translations: {
      "zh": "视频任务不存在或无权访问",
      "en": "Video task does not exist or access denied",
      "ja": "動画タスクが存在しないかアクセス権がありません",
      "ko": "비디오 작업이 없거나 접근 권한이 없습니다",
      "vi": "Tác vụ video không tồn tại hoặc không có quyền truy cập",
      "th": "ไม่มีงานวิดีโอหรือไม่มีสิทธิ์เข้าถึง",
      "id": "Tugas video tidak ada atau akses ditolak",
      "es": "La tarea de video no existe o acceso denegado",
      "fr": "La tâche vidéo n'existe pas ou accès refusé",
      "pt": "A tarefa de vídeo não existe ou acesso negado",
      "de": "Videoaufgabe existiert nicht oder Zugriff verweigert",
      "it": "L'attività video non esiste o accesso negato",
      "ru": "Видеозадача не найдена или доступ запрещен",
      "tr": "Video görevi mevcut değil veya erişim reddedildi",
    }
  },
  {
    regex: /任务不存在或无权访问/g,
    translations: {
      "zh": "任务不存在或无权访问",
      "en": "Task does not exist or access denied",
      "ja": "タスクが存在しないかアクセス権がありません",
      "ko": "작업이 없거나 접근 권한이 없습니다",
      "vi": "Tác vụ không tồn tại hoặc không có quyền truy cập",
      "th": "ไม่มีงานหรือไม่มีสิทธิ์เข้าถึง",
      "id": "Tugas tidak ada atau akses ditolak",
      "es": "La tarea no existe o acceso denegado",
      "fr": "La tâche n'existe pas ou accès refusé",
      "pt": "A tarefa não existe ou acesso negado",
      "de": "Aufgabe existiert nicht oder Zugriff verweigert",
      "it": "L'attività non esiste o accesso negato",
      "ru": "Задача не найдена или доступ запрещен",
      "tr": "Görev mevcut değil veya erişim reddedildi",
    }
  },
  {
    regex: /未找到可更新状态的任务/g,
    translations: {
      "zh": "未找到可更新状态的任务",
      "en": "Task not found for status update",
      "ja": "ステータス更新対象のタスクが見つかりません",
      "ko": "상태를 업데이트할 작업을 찾을 수 없습니다",
      "vi": "Không tìm thấy tác vụ để cập nhật trạng thái",
      "th": "ไม่พบงานสำหรับอัปเดตสถานะ",
      "id": "Tugas tidak ditemukan untuk pembaruan status",
      "es": "No se encontró tarea para actualizar estado",
      "fr": "Tâche introuvable pour mise à jour du statut",
      "pt": "Tarefa não encontrada para atualização de status",
      "de": "Keine Aufgabe zum Status-Update gefunden",
      "it": "Attività non trovata per l'aggiornamento stato",
      "ru": "Задача для обновления статуса не найдена",
      "tr": "Durum güncellemesi için görev bulunamadı",
    }
  },
  {
    regex: /未授权[：:]\s*请携带有效凭证登录/g,
    translations: {
      "zh": "未授权：请携带有效凭证登录",
      "en": "Unauthorized: Please log in with valid credentials",
      "ja": "未認証: 有効な資格情報でログインしてください",
      "ko": "권한 없음: 유효한 자격 증명으로 로그인하세요",
      "vi": "Chưa xác thực: Vui lòng đăng nhập bằng thông tin hợp lệ",
      "th": "ไม่ได้รับอนุญาต: กรุณาเข้าสู่ระบบด้วยข้อมูลที่ถูกต้อง",
      "id": "Tidak sah: Silakan masuk dengan kredensial yang valid",
      "es": "No autorizado: Inicie sesión con credenciales válidas",
      "fr": "Non autorisé : Veuillez vous connecter avec des identifiants valides",
      "pt": "Não autorizado: Faça login com credenciais válidas",
      "de": "Nicht autorisiert: Bitte mit gültigen Zugangsdaten anmelden",
      "it": "Non autorizzato: Accedi con credenziali valide",
      "ru": "Не авторизовано: Войдите с действительными данными",
      "tr": "Yetkisiz: Lütfen geçerli kimlik bilgileriyle giriş yapın",
    }
  },
  {
    regex: /未授权[：:]\s*请先登录/g,
    translations: {
      "zh": "未授权：请先登录",
      "en": "Unauthorized: Please log in first",
      "ja": "未認証: 先にログインしてください",
      "ko": "권한 없음: 먼저 로그인하세요",
      "vi": "Chưa xác thực: Vui lòng đăng nhập trước",
      "th": "ไม่ได้รับอนุญาต: กรุณาเข้าสู่ระบบก่อน",
      "id": "Tidak sah: Silakan masuk terlebih dahulu",
      "es": "No autorizado: Inicie sesión primero",
      "fr": "Non autorisé : Veuillez vous connecter d'abord",
      "pt": "Não autorizado: Faça login primeiro",
      "de": "Nicht autorisiert: Bitte zuerst anmelden",
      "it": "Non autorizzato: Accedi prima",
      "ru": "Не авторизовано: Сначала войдите в систему",
      "tr": "Yetkisiz: Lütfen önce giriş yapın",
    }
  },
  {
    regex: /未授权或无效的用户 Token/g,
    translations: {
      "zh": "未授权或无效的用户 Token",
      "en": "Unauthorized or invalid user token",
      "ja": "未認証または無効なユーザートークン",
      "ko": "권한 없음 또는 유효하지 않은 사용자 토큰",
      "vi": "Token người dùng không hợp lệ hoặc chưa xác thực",
      "th": "ไม่ได้รับอนุญาตหรือโทเค็นผู้ใช้ไม่ถูกต้อง",
      "id": "Token pengguna tidak valid atau tidak sah",
      "es": "Token de usuario inválido o no autorizado",
      "fr": "Jeton utilisateur invalide ou non autorisé",
      "pt": "Token de usuário inválido ou não autorizado",
      "de": "Ungültiges oder nicht autorisiertes Benutzer-Token",
      "it": "Token utente non valido o non autorizzato",
      "ru": "Недействительный токен или нет доступа",
      "tr": "Yetkisiz veya geçersiz kullanıcı belirteci",
    }
  },
  {
    regex: /缺少必要参数或参数非法/g,
    translations: {
      "zh": "缺少必要参数或参数非法",
      "en": "Missing required parameters or invalid parameters",
      "ja": "必須パラメータが不足しているか不正です",
      "ko": "필수 매개변수가 없거나 잘못되었습니다",
      "vi": "Thiếu tham số bắt buộc hoặc tham số không hợp lệ",
      "th": "ขาดพารามิเตอร์ที่จำเป็นหรือพารามิเตอร์ไม่ถูกต้อง",
      "id": "Parameter wajib hilang atau tidak valid",
      "es": "Faltan parámetros obligatorios o son inválidos",
      "fr": "Paramètres requis manquants ou invalides",
      "pt": "Parâmetros obrigatórios ausentes ou inválidos",
      "de": "Erforderliche Parameter fehlen oder sind ungültig",
      "it": "Parametri obbligatori mancanti o non validi",
      "ru": "Отсутствуют или неверны обязательные параметры",
      "tr": "Gerekli parametreler eksik veya geçersiz",
    }
  },
  {
    regex: /微积分 FRQ/g,
    translations: {
      "zh": "微积分 FRQ",
      "en": "AP Calculus FRQ",
      "ja": "微積分 FRQ",
      "ko": "미적분 FRQ",
      "vi": "Giải tích FRQ",
      "th": "แคลคูลัส FRQ",
      "id": "Kalkulus FRQ",
      "es": "Cálculo AP FRQ",
      "fr": "Calcul AP FRQ",
      "pt": "Cálculo AP FRQ",
      "de": "Analysis FRQ",
      "it": "Calcolo AP FRQ",
      "ru": "Матан AP FRQ",
      "tr": "Kalkülüs FRQ",
    }
  },
  {
    regex: /微积分 MCQ/g,
    translations: {
      "zh": "微积分 MCQ",
      "en": "AP Calculus MCQ",
      "ja": "微積分 MCQ",
      "ko": "미적분 MCQ",
      "vi": "Giải tích MCQ",
      "th": "แคลคูลัส MCQ",
      "id": "Kalkulus MCQ",
      "es": "Cálculo AP MCQ",
      "fr": "Calcul AP MCQ",
      "pt": "Cálculo AP MCQ",
      "de": "Analysis MCQ",
      "it": "Calcolo AP MCQ",
      "ru": "Матан AP MCQ",
      "tr": "Kalkülüs MCQ",
    }
  },
  {
    regex: /对比学单词|单词对比/g,
    translations: {
      "zh": "对比学单词",
      "en": "Compare English Word",
      "ja": "英単語比較",
      "ko": "영단어 비교",
      "vi": "So sánh từ tiếng Anh",
      "th": "เปรียบเทียบคำศัพท์อังกฤษ",
      "id": "Bandingkan Kata Inggris",
      "es": "Comparar Palabras",
      "fr": "Comparaison de mots",
      "pt": "Comparar Palavras",
      "de": "Wortvergleich",
      "it": "Confronto Parole",
      "ru": "Сравнение слов",
      "tr": "İngilizce Kelime Karşılaştır",
    }
  }
];

export function localizeScriptLog(rawText: string, lang?: string | null): string {
  if (!rawText || typeof rawText !== 'string') return '';
  const activeLang = normalizeScriptLang(lang || getActiveScriptLang());
  if (activeLang === 'zh') return rawText;

  let text = rawText;
  for (const rule of SCRIPT_I18N_RULES) {
    const targetTpl = rule.translations[activeLang] || rule.translations.en;
    if (!targetTpl) continue;
    rule.regex.lastIndex = 0;
    text = text.replace(rule.regex, targetTpl);
  }
  return text;
}

// ──   (  14  ) ───────────────────────────
function log(msg: string, color: 'green' | 'blue' | 'yellow' | 'red' | 'gray' = 'gray', lang?: string) {
  const colors = {
    green: '\x1b[32m',
    blue: '\x1b[34m',
    yellow: '\x1b[33m',
    red: '\x1b[31m',
    gray: '\x1b[90m',
  };
  const reset = '\x1b[0m';
  const activeLang = normalizeScriptLang(lang || getActiveScriptLang());
  const localizedMsg = localizeScriptLog(msg, activeLang);
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log(`${colors.gray}[${time}]${reset} ${colors[color]}${localizedMsg}${reset}`);
}

// ──   ──────────────────────────────────────────────────────
async function retryOperation<T>(
  operation: () => Promise<T>,
  maxRetries = 3,
  delayMs = 2000,
  operationName?: string
): Promise<T> {
  const opName = operationName || localizeScriptLog('网络操作');
  let lastError: any;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (err: any) {
      lastError = err;
      if (err?.isFatal || (err?.statusCode && [400, 401, 403, 404, 405].includes(err.statusCode))) {
        throw err;
      }
      const detail = err?.cause?.message ? `${err.message} (${err.cause.message})` : (err.message || String(err));
      if (attempt < maxRetries) {
        const waitTime = delayMs * Math.min(attempt, 3);
        log(localizeScriptLog(`[重试 ${attempt}/${maxRetries}] ${opName} 发生异常: ${detail}，${(waitTime / 1000).toFixed(1)}秒后重试...`), 'yellow');
        await new Promise((resolve) => setTimeout(resolve, waitTime));
      }
    }
  }
  throw lastError;
}

// ── 1. 任务拉取与原子抢单 ──────────────────────────────────
function detectIsElectronClient(): boolean {
  const args = process.argv.slice(2);
  if (args.includes('--client=electron') || args.some((a) => a.startsWith('--client=electron'))) return true;
  if (args.includes('--scope=current_user') || args.some((a) => a.startsWith('--scope=current_user'))) return true;
  if (process.env.SHORTVIDEO_CLIENT_MODE === 'electron' || process.env.SHORTVIDEO_CLIENT_SCOPE === 'current_user') return true;
  return false;
}

const IS_ELECTRON_CLIENT = detectIsElectronClient();
let activeClientScope: 'current_user' | 'all_users' = IS_ELECTRON_CLIENT ? 'current_user' : 'all_users';

export function buildWorkerRequestHeaders(
  baseHeaders: Record<string, string> = {},
  token: string = CURRENT_AUTH_TOKEN,
  scope: 'current_user' | 'all_users' = activeClientScope
): Record<string, string> {
  const activeLang = getActiveScriptLang();
  const headers: Record<string, string> = {
    ...baseHeaders,
    'x-ui-lang': activeLang,
    'Accept-Language': activeLang,
    'x-scope': scope,
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const renderSecret = (process.env.RENDER_SECRET || process.env.SHORTVIDEO_RENDER_SECRET || '').trim();
  if (renderSecret) {
    headers['x-render-secret'] = renderSecret;
  }
  return headers;
}

async function fetchWaitingTasks(
  baseUrl: string,
  token: string = CURRENT_AUTH_TOKEN,
  scope: 'current_user' | 'all_users' = activeClientScope
): Promise<any[]> {
  const targetUrl = `${baseUrl.replace(/\/+$/, '')}/api/video/compare-english-word/tasks`;
  try {
    const headers = buildWorkerRequestHeaders({
      'Content-Type': 'application/json',
    }, token, scope);

    const res = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        action: 'get_pending_render_tasks',
        client: scope === 'current_user' ? 'electron' : 'cli',
        scope,
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      log(localizeScriptLog(`拉取待渲染任务失败 (HTTP ${res.status}): ${res.statusText}`), 'red');
      return [];
    }

    const data = await res.json();
    if (data && data.success && Array.isArray(data.tasks)) {
      return data.tasks;
    }
    log(localizeScriptLog(`拉取待渲染任务失败: 服务端响应格式不符合预期`), 'red');
    return [];
  } catch (err: any) {
    log(localizeScriptLog(`连接渲染调度服务端失败 (${baseUrl}): ${err.message}`), 'red');
    return [];
  }
}

export type VideoModule = 'compare-english-word' | 'ap-calculus-mcq' | 'ap-calculus-frq';

export function inferModuleFromHints(
  moduleHint?: string,
  folderPath?: string,
  taskId?: string | number
): VideoModule {
  const hint = String(moduleHint || '').trim().toLowerCase().replace(/[-_\s]/g, '');
  if (hint === 'apcalculusfrq') return 'ap-calculus-frq';
  if (hint === 'apcalculusmcq') return 'ap-calculus-mcq';
  if (hint === 'compareenglishword') return 'compare-english-word';

  const f = String(folderPath || '').trim().toLowerCase();
  const tid = String(taskId || '').trim().toLowerCase();
  if (
    f.includes('apcalculusfrq') ||
    f.includes('ap-calculus-frq') ||
    tid.includes('ap-calculus-frq') ||
    tid.startsWith('frq-') ||
    tid.startsWith('frq_')
  ) {
    return 'ap-calculus-frq';
  }
  if (
    f.includes('apcalculusmcq') ||
    f.includes('ap-calculus-mcq') ||
    tid.includes('ap-calculus-mcq') ||
    tid.startsWith('mcq-') ||
    tid.startsWith('mcq_')
  ) {
    return 'ap-calculus-mcq';
  }
  return 'compare-english-word';
}

export function detectTaskModule(task: any): VideoModule {
  if (!task || typeof task !== 'object') return 'compare-english-word';

  const explicitHint = task.__module || task.module;
  const folderStr = typeof task.folderPath === 'string' ? task.folderPath : '';
  const idStr = typeof task.videoId === 'string' ? task.videoId : (task.id != null ? String(task.id) : '');

  if (
    explicitHint ||
    /ap[\s_-]?calculus|^(frq|mcq)[-_]/i.test(folderStr) ||
    /ap[\s_-]?calculus|^(frq|mcq)[-_]/i.test(idStr)
  ) {
    const inferred = inferModuleFromHints(explicitHint, folderStr, idStr);
    if (inferred !== 'compare-english-word' || String(explicitHint || '').toLowerCase().includes('compare')) {
      return inferred;
    }
  }

  const summary = task.summaryData && typeof task.summaryData === 'object' ? task.summaryData : null;
  // 仅依据 FRQ 专属结构字段判断（禁用 question_header，因 MCQ 也携带该字段会导致错判 404）
  if (
    Boolean(task.boards) ||
    Boolean(summary?.boards) ||
    Boolean(task.official_scoring_rubric) ||
    Boolean(summary?.official_scoring_rubric) ||
    Boolean(task.problem_analysis) ||
    Boolean(summary?.problem_analysis) ||
    Boolean(task.diagram) ||
    Boolean(summary?.diagram) ||
    Boolean(task.parts) ||
    Boolean(summary?.parts) ||
    Boolean(summary?._meta?.slot_meta)
  ) {
    return 'ap-calculus-frq';
  }

  if (
    Boolean(task.scene_1_intro) ||
    Boolean(summary?.scene_1_intro) ||
    Boolean(task.scene_2_derivation) ||
    Boolean(summary?.scene_2_derivation) ||
    Boolean(task.scene_3_traps) ||
    Boolean(summary?.scene_3_traps) ||
    Boolean(task.scene_5_challenge) ||
    Boolean(summary?.scene_5_challenge) ||
    Boolean(task.course) ||
    Boolean(task.question)
  ) {
    return 'ap-calculus-mcq';
  }

  return 'compare-english-word';
}

function parseRetryAfterMs(res: Response): number | undefined {
  try {
    const raw = res.headers?.get?.('retry-after');
    if (!raw) return undefined;
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(300000, secs * 1000);
    }
    const dateMs = Date.parse(raw);
    if (!Number.isNaN(dateMs)) {
      const diff = dateMs - Date.now();
      if (diff > 0) return Math.min(300000, diff);
    }
  } catch {}
  return undefined;
}

async function claimNextTask(
  baseUrl: string,
  token: string = CURRENT_AUTH_TOKEN,
  scope: 'current_user' | 'all_users' = activeClientScope,
  module: VideoModule = 'compare-english-word'
): Promise<any | null> {
  const endpoint = module === 'ap-calculus-frq' ? 'ap-calculus-frq' : module === 'ap-calculus-mcq' ? 'ap-calculus-mcq' : 'compare-english-word';
  const targetUrl = `${baseUrl.replace(/\/+$/, '')}/api/video/${endpoint}/tasks`;
  try {
    const headers = buildWorkerRequestHeaders({ 'Content-Type': 'application/json' }, token, scope);

    const res = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        action: 'claim_next_task',
        client: scope === 'current_user' ? 'electron' : 'cli',
        scope,
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (res.status === 401 || res.status === 403) {
      const authErr: any = new Error(`HTTP ${res.status} 鉴权失败`);
      authErr.status = res.status;
      throw authErr;
    }
    if (!res.ok) {
      const httpErr: any = new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
      httpErr.status = res.status;
      const retryAfterMs = parseRetryAfterMs(res);
      if (retryAfterMs) httpErr.retryAfterMs = retryAfterMs;
      throw httpErr;
    }
    const data = await res.json();
    if (data && data.success && data.task) {
      data.task.__module = module;
      return data.task;
    }
    return null;
  } catch (err: any) {
    if (err?.status) throw err;
    const netErr: any = new Error(err?.message || '网络请求失败');
    netErr.isNetworkError = true;
    throw netErr;
  }
}

let lastSuccessfulModule: VideoModule = 'ap-calculus-frq';
const pollClientErrorCounts: Record<VideoModule, number> = {
  'compare-english-word': 0,
  'ap-calculus-mcq': 0,
  'ap-calculus-frq': 0,
};
const disabledPollModules: Set<VideoModule> = new Set();
const MAX_MODULE_POLL_CLIENT_FAILURES = 3;

async function claimNextTaskAnyModule(
  baseUrl: string,
  token: string = CURRENT_AUTH_TOKEN,
  scope: 'current_user' | 'all_users' = activeClientScope
): Promise<any | null> {
  const allModules: VideoModule[] = ['compare-english-word', 'ap-calculus-mcq', 'ap-calculus-frq'];
  const activeModules = allModules.filter((m) => !disabledPollModules.has(m));
  if (activeModules.length === 0) {
    const err: any = new Error('所有渲染模块接口均不可用');
    err.status = 404;
    throw err;
  }

  // 智能记忆亲和性：优先探测最近成功抢单的模块，避免每次批量任务都产生 2 次冗余无效 HTTP 与 D1 请求
  const orderedModules = disabledPollModules.has(lastSuccessfulModule)
    ? activeModules
    : [lastSuccessfulModule, ...activeModules.filter((m) => m !== lastSuccessfulModule)];

  let lastError: any = null;
  let errorCount = 0;

  for (const mod of orderedModules) {
    try {
      const task = await claimNextTask(baseUrl, token, scope, mod);
      pollClientErrorCounts[mod] = 0;
      if (task) {
        lastSuccessfulModule = mod;
        return task;
      }
    } catch (err: any) {
      if (err?.status === 401 || err?.status === 403) {
        throw err;
      }
      if (err?.status === 400 || err?.status === 404 || err?.status === 405 || err?.status === 410 || err?.status === 422) {
        pollClientErrorCounts[mod] = (pollClientErrorCounts[mod] || 0) + 1;
        if (pollClientErrorCounts[mod] >= MAX_MODULE_POLL_CLIENT_FAILURES) {
          disabledPollModules.add(mod);
          log(localizeScriptLog(`🛑 [${mod}] 轮询接口连续 ${pollClientErrorCounts[mod]} 次返回 HTTP ${err.status}，已自动屏蔽该模块轮询`), 'yellow');
        }
      }
      errorCount++;
      lastError = err;
    }
  }

  // 若全部活跃模块均请求失败（例如全线 404/429/5xx 或断网），向上抛出以触发退避保护
  if (errorCount === orderedModules.length && lastError) {
    throw lastError;
  }
  return null;
}

// ── 2. 更新任务状态 ─────────────────────────────────────────────
export async function updateTaskStatus(
  baseUrl: string,
  taskId: string | number,
  status: 'rendering' | 'video_finished' | 'waiting_render',
  videoPath?: string,
  folderPath?: string,
  videoSize?: number,
  videos?: Record<string, string>,
  token: string = CURRENT_AUTH_TOKEN,
  module?: VideoModule,
  scope: 'current_user' | 'all_users' = activeClientScope
): Promise<boolean> {
  const effectiveModule: VideoModule = inferModuleFromHints(module, folderPath, taskId);
  const endpoint = effectiveModule === 'ap-calculus-frq' ? 'ap-calculus-frq' : effectiveModule === 'ap-calculus-mcq' ? 'ap-calculus-mcq' : 'compare-english-word';
  const targetUrl = `${baseUrl.replace(/\/+$/, '')}/api/video/${endpoint}/tasks`;
  try {
    return await retryOperation(
      async () => {
        const headers = buildWorkerRequestHeaders({
          'Content-Type': 'application/json',
        }, token, scope);

        const res = await fetch(targetUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            action: 'update_render_status',
            scope,
            taskId,
            folderPath,
            status,
            videoPath,
            videoSize,
            videos,
          }),
          signal: AbortSignal.timeout(15000),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 && status === 'waiting_render' && data?.isLocked) {
          return true;
        }
        if (!res.ok) {
          const httpErr: any = new Error(`HTTP ${res.status}: ${data?.error || res.statusText || 'Request failed'}`);
          httpErr.statusCode = res.status;
          if ([400, 401, 403, 404, 405].includes(res.status)) {
            httpErr.isFatal = true;
          }
          throw httpErr;
        }
        if (!data?.success) {
          throw new Error(data?.error || 'Server returned unsuccessful response');
        }
        return true;
      },
      2,
      1500,
      localizeScriptLog(`更新状态为 ${status}`)
    );
  } catch (err: any) {
    log(localizeScriptLog(`更新任务状态(${status})失败: ${err.message}`), 'red');
    return false;
  }
}

// 专为长连接大文件上传维护的全局 TCP Agent，支持长超时与 Keep-Alive 握手复用
const HttpsAgentClass = (https as any).Agent || (https as any).default?.Agent || https.Agent;
const HttpAgentClass = (http as any).Agent || (http as any).default?.Agent || http.Agent;

const keepAliveHttpsAgent = new HttpsAgentClass({
  keepAlive: true,
  keepAliveMsecs: 10000,
  maxSockets: 10,
  timeout: 600000,
});
const keepAliveHttpAgent = new HttpAgentClass({
  keepAlive: true,
  keepAliveMsecs: 10000,
  maxSockets: 10,
  timeout: 600000,
});

/**
 * 健壮的 HTTP/HTTPS 二进制大文件上传，专为视频大文件设计：
 * 1. 基于 Node.js 原生 https/http 模块，零第三方依赖，彻底规避 Node 18+ undici fetch 默认 30 秒 bodyTimeout / headersTimeout 截断问题
 * 2. 显式设置 Content-Length，防止反向代理和 CDN 按 Chunked 方式处理大文件引发网络重置
 * 3. 超长 TCP/Socket 超时保护 (10分钟 / 600000ms)，支持 Keep-Alive 连接复用
 * 4. 流式管道上传 (fs.createReadStream)，不占用大量内存 Buffer
 * 5. 详细捕获底层 Socket / DNS / TLS / HTTP 状态错误
 */
async function uploadFileViaNativeHttp(
  targetUrl: URL,
  filePath: string,
  customHeaders: Record<string, string>,
  timeoutMs = 600000
): Promise<{ success: boolean; cdnUrl?: string; error?: string }> {
  return new Promise((resolve, reject) => {
    let isSettled = false;
    const safeResolve = (val: { success: boolean; cdnUrl?: string; error?: string }) => {
      if (!isSettled) {
        isSettled = true;
        resolve(val);
      }
    };
    const safeReject = (err: any) => {
      if (!isSettled) {
        isSettled = true;
        reject(err);
      }
    };

    if (!fs.existsSync(filePath)) {
      return safeReject(new Error(`Local video file not found: ${filePath}`));
    }
    const stat = fs.statSync(filePath);
    const fileSize = stat.size;

    const isHttps = targetUrl.protocol === 'https:';
    const client: any = isHttps ? https : http;
    const requestFn =
      typeof client.request === 'function'
        ? client.request.bind(client)
        : typeof client.default?.request === 'function'
        ? client.default.request.bind(client.default)
        : null;

    if (!requestFn) {
      return safeReject(new Error(`HTTP client request function not found for protocol: ${targetUrl.protocol}`));
    }

    const headers: Record<string, string | number> = {
      ...customHeaders,
      'Content-Type': customHeaders['Content-Type'] || 'video/mp4',
      'Content-Length': fileSize,
      'Connection': 'keep-alive',
    };

    const options: https.RequestOptions = {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port ? Number(targetUrl.port) : (isHttps ? 443 : 80),
      path: targetUrl.pathname + targetUrl.search,
      method: 'POST',
      headers,
      timeout: timeoutMs,
      agent: isHttps ? keepAliveHttpsAgent : keepAliveHttpAgent,
    };

    const startTime = Date.now();
    let uploadedBytes = 0;
    let lastLogTime = Date.now();

    const req = requestFn(options, (res: any) => {
      let responseBody = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        responseBody += chunk;
      });
      res.on('end', () => {
        let json: any = {};
        try {
          json = responseBody ? JSON.parse(responseBody) : {};
        } catch (_) {
          json = {};
        }

        const statusCode = res.statusCode || 0;
        if (statusCode >= 200 && statusCode < 300 && (json.success || !responseBody.includes('error'))) {
          safeResolve({ success: true, cdnUrl: json.cdnUrl });
        } else {
          const errMsg = json.error || `HTTP ${statusCode} ${res.statusMessage || ''}`.trim() || responseBody.slice(0, 200);
          const err: any = new Error(errMsg);
          err.statusCode = statusCode;
          if ([400, 401, 403, 404, 405].includes(statusCode)) {
            err.isFatal = true;
          }
          safeReject(err);
        }
      });
    });

    req.on('timeout', () => {
      const err: any = new Error(`Upload timed out after ${timeoutMs / 1000} seconds`);
      err.code = 'ETIMEDOUT';
      req.destroy(err);
      safeReject(err);
    });

    req.on('error', (err: any) => {
      const code = err.code ? `[${err.code}] ` : '';
      safeReject(new Error(`${code}${err.message || 'Network error during video upload'}`));
    });

    const fileStream = fs.createReadStream(filePath);
    fileStream.on('data', (chunk: Buffer | string) => {
      uploadedBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      const now = Date.now();
      // 达到 3 秒且有实际体积时，在终端实时输出上传百分比与瞬时速度
      if (now - lastLogTime >= 3000 && fileSize > 0) {
        lastLogTime = now;
        const pct = Math.min(99.9, (uploadedBytes / fileSize) * 100).toFixed(1);
        const upMb = (uploadedBytes / 1024 / 1024).toFixed(1);
        const totMb = (fileSize / 1024 / 1024).toFixed(1);
        const sec = Math.max(0.1, (now - startTime) / 1000);
        const speed = (uploadedBytes / 1024 / 1024 / sec).toFixed(2);
        log(localizeScriptLog(`  ⏳ 上传进度: ${pct}% (${upMb}/${totMb} MB, ${speed} MB/s)`), 'gray');
      }
    });

    fileStream.on('error', (err) => {
      req.destroy(err);
      safeReject(err);
    });

    fileStream.pipe(req);
  });
}

// ── 2.1 服务端代理上传 MP4 产物至 Cloudflare R2 ─────────────────────────
export async function uploadVideoViaServerProxy(
  baseUrl: string,
  taskId: string | number,
  lang: string,
  filePath: string,
  filename: string,
  folderPath?: string,
  token: string = CURRENT_AUTH_TOKEN,
  isFinished: boolean = false,
  module?: VideoModule,
  scope: 'current_user' | 'all_users' = activeClientScope
): Promise<{ success: boolean; cdnUrl?: string; error?: string }> {
  const effectiveModule: VideoModule = inferModuleFromHints(module, folderPath, taskId);
  const endpoint = effectiveModule === 'ap-calculus-frq' ? 'ap-calculus-frq' : effectiveModule === 'ap-calculus-mcq' ? 'ap-calculus-mcq' : 'compare-english-word';
  const targetUrl = new URL(`${baseUrl.replace(/\/+$/, '')}/api/video/${endpoint}/upload-video`);
  targetUrl.searchParams.set('taskId', String(taskId));
  targetUrl.searchParams.set('lang', lang);
  targetUrl.searchParams.set('filename', filename);
  if (folderPath) {
    targetUrl.searchParams.set('folderPath', folderPath);
  }
  if (isFinished) {
    targetUrl.searchParams.set('isFinished', 'true');
  }

  const stat = fs.existsSync(filePath) ? fs.statSync(filePath) : null;
  const fileSize = stat ? stat.size : 0;

  const baseUploadHeaders: Record<string, string> = {
    'Content-Type': 'video/mp4',
    'Content-Length': String(fileSize),
    'x-task-id': encodeURIComponent(String(taskId)),
    'x-lang': encodeURIComponent(lang),
    'x-filename': encodeURIComponent(filename),
  };
  if (isFinished) {
    baseUploadHeaders['x-is-finished'] = 'true';
  }
  if (folderPath) {
    baseUploadHeaders['x-folder-path'] = encodeURIComponent(folderPath);
  }
  const headers = buildWorkerRequestHeaders(baseUploadHeaders, token, scope);
  if (!token) {
    log(localizeScriptLog(`⚠️ [鉴权警告] 当前未传入登录 Token (CURRENT_AUTH_TOKEN 为空)，代理上传将被服务端拒绝 (401)`), 'red');
  }

  return await retryOperation(
    async () => {
      try {
        // 优先使用原生流式高抗超时 HTTP 请求通道
        return await uploadFileViaNativeHttp(targetUrl, filePath, headers, 600000);
      } catch (nativeErr: any) {
        // 若已是明确的不可重试错误（如 401 凭证失效、404 任务不存在等），直接抛出，无需无谓回退
        if (nativeErr?.isFatal || (nativeErr?.statusCode && [400, 401, 403, 404, 405].includes(nativeErr.statusCode))) {
          throw nativeErr;
        }
        // 若原生通道异常，回退尝试显式 Content-Length 的 fetch 上传
        try {
          const fileBytes = fs.readFileSync(filePath);
          const res = await fetch(targetUrl.toString(), {
            method: 'POST',
            headers,
            body: new Uint8Array(fileBytes),
            signal: AbortSignal.timeout(300000), // 5分钟
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.success) {
            const fetchErr: any = new Error(data.error || `HTTP ${res.status} ${res.statusText}`);
            fetchErr.statusCode = res.status;
            if ([400, 401, 403, 404, 405].includes(res.status)) {
              fetchErr.isFatal = true;
            }
            throw fetchErr;
          }
          return { success: true, cdnUrl: data.cdnUrl };
        } catch (fetchErr: any) {
          // 抛出更详尽的错误根因并保留致命 HTTP 状态码
          const statusCode = fetchErr?.statusCode ?? nativeErr?.statusCode;
          const isFatal = Boolean(fetchErr?.isFatal || nativeErr?.isFatal || (statusCode && [400, 401, 403, 404, 405].includes(statusCode)));
          const combined = nativeErr?.message && fetchErr?.message !== nativeErr?.message
            ? `${nativeErr.message} (fallback: ${fetchErr?.message})`
            : (fetchErr?.message || nativeErr?.message || 'Upload failed');
          const combinedErr: any = new Error(combined);
          if (statusCode) combinedErr.statusCode = statusCode;
          if (isFatal) combinedErr.isFatal = true;
          throw combinedErr;
        }
      }
    },
    5,
    3000,
    localizeScriptLog(`服务端代理上传视频 (${lang})`)
  );
}


// ── 3. Remotion 模板核心缓存与执行 ────────────────────────────────────────────
// 根据不同视频模板隔离运行缓存目录（如 CompareEnglishWord 与 ApCalculusMCQ 互不污染）
function getBundleCacheDir(moduleName: string = 'CompareEnglishWord'): string {
  if (process.env.REMOTION_BUNDLE_CACHE_BASE_DIR) {
    return path.join(process.env.REMOTION_BUNDLE_CACHE_BASE_DIR, moduleName);
  }
  if (process.env.REMOTION_BUNDLE_CACHE_DIR) {
    const customDir = process.env.REMOTION_BUNDLE_CACHE_DIR;
    const lastPart = path.basename(customDir);
    const parentDir = path.dirname(customDir);
    if (lastPart === 'CompareEnglishWord' && moduleName !== 'CompareEnglishWord') {
      return path.join(parentDir, moduleName);
    }
    return customDir;
  }
  return path.resolve(ROOT_DIR, 'BundledCodeCache', moduleName);
}

const BUNDLE_CACHE_DIR = getBundleCacheDir('CompareEnglishWord');

/**
 * 动态定位 Remotion 执行器：
 * 独立客户端环境下优先使用安装包自带的 @remotion/cli/remotion-cli.js，免外部环境依赖
 */
function getRemotionExecutor(): { command: string; baseArgs: string[]; isNode: boolean } {
  const exeDir = process.execPath ? path.dirname(process.execPath) : '';
  const procResourcesPath =
    process.env.ELECTRON_RESOURCES_PATH ||
    (process as any).resourcesPath ||
    (exeDir ? path.join(exeDir, 'resources') : '');

  const candidates = [
    path.join(procResourcesPath, 'app.asar.unpacked', 'node_modules', '@remotion', 'cli', 'remotion-cli.js'),
    path.join(procResourcesPath, 'app.asar', 'node_modules', '@remotion', 'cli', 'remotion-cli.js'),
    path.join(__dirname, '..', 'node_modules', '@remotion', 'cli', 'remotion-cli.js'),
    path.join(__dirname, '..', '..', 'node_modules', '@remotion', 'cli', 'remotion-cli.js'),
    path.join(process.cwd(), 'node_modules', '@remotion', 'cli', 'remotion-cli.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return { command: process.execPath, baseArgs: [c], isNode: true };
    }
  }
  return { command: 'npx', baseArgs: ['remotion'], isNode: false };
}

function buildEnhancedNodePath(): string {
  const procResources = (process as any).resourcesPath || '';
  const candidates = [
    path.join(procResources, 'app.asar', 'node_modules'),
    path.join(procResources, 'app.asar.unpacked', 'node_modules'),
    path.resolve(ROOT_DIR, 'node_modules'),
    path.resolve(ROOT_DIR, '..', 'node_modules'),
    path.resolve(ROOT_DIR, '..', 'ShortVideo', 'node_modules'),
    path.resolve(__dirname, '..', 'node_modules'),
    path.resolve(__dirname, '..', '..', 'node_modules'),
    path.resolve(__dirname, '..', '..', 'ShortVideo', 'node_modules'),
    path.resolve(process.cwd(), 'node_modules'),
    process.env.NODE_PATH || '',
  ];

  const validPaths: string[] = [];
  const seen = new Set<string>();

  for (const p of candidates) {
    if (!p) continue;
    try {
      if (p.includes('.asar') || fs.existsSync(p)) {
        if (!seen.has(p)) {
          seen.add(p);
          validPaths.push(p);
        }
      }
    } catch (_) {}
  }

  return validPaths.join(path.delimiter);
}

/**
 * 校验 Remotion Bundle 是否属于当前匹配的 4.0.534 版本
 * 严格防止复用 4.0.520 的旧缓存导致版本不匹配警告
 */
function isRemotionBundleValid(bundleDir: string, moduleName?: string): boolean {
  const indexHtml = path.join(bundleDir, 'index.html');
  const bundleJs = path.join(bundleDir, 'bundle.js');
  if (!fs.existsSync(indexHtml) || !fs.existsSync(bundleJs)) {
    return false;
  }

  // 基础完整性校验：bundle.js 必须具备合理大小（正常约为 2.4MB，防止文件截断或损坏）
  try {
    const stat = fs.statSync(bundleJs);
    if (stat.size < 500000) {
      return false;
    }
  } catch (_) {
    return false;
  }

  const versionFile = path.join(bundleDir, 'remotion-version.json');
  if (fs.existsSync(versionFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(versionFile, 'utf8'));
      if (data && data.version !== '4.0.534') {
        return false;
      }
    } catch (_) {
      return false;
    }
  }

  try {
    const stat = fs.statSync(bundleJs);
    const readLen = Math.min(stat.size, 100000);
    const fd = fs.openSync(bundleJs, 'r');
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf as any, 0, readLen, 0);
    fs.closeSync(fd);
    const head = buf.toString('utf8');
    if (head.includes('4.0.520') && !head.includes('4.0.534')) {
      return false;
    }
  } catch (_) {}

  return true;
}

/**
 * 递归复制目录，深度兼容 Electron app.asar 虚拟归档与普通物理路径
 * 规避 Node 原生 fs.cpSync 在面对 asar 路径时调用 native opendir 抛出 ENOENT 的问题
 */
function copyDirSafe(srcDir: string, destDir: string): void {
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }
  const entries = fs.readdirSync(srcDir);
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry);
    const destPath = path.join(destDir, entry);
    const stat = fs.statSync(srcPath);
    if (stat.isDirectory()) {
      copyDirSafe(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * 动态检索可用的内置预编译渲染包路径 (优先按模块专属查找)
 */
function getBuiltinBundleDir(moduleName: string = 'CompareEnglishWord'): string | null {
  const exeDir = process.execPath ? path.dirname(process.execPath) : '';
  const procResourcesPath =
    process.env.ELECTRON_RESOURCES_PATH ||
    (process as any).resourcesPath ||
    (exeDir ? path.join(exeDir, 'resources') : '');

  const builtInBundleDirs = [
    process.env.REMOTION_BUILTIN_BUNDLE_DIR ? path.join(process.env.REMOTION_BUILTIN_BUNDLE_DIR, moduleName) : '',
    process.env.REMOTION_BUILTIN_BUNDLE_DIR,
    path.join(procResourcesPath, 'app.asar.unpacked', 'build', 'remotion-bundle', moduleName),
    path.join(procResourcesPath, 'app.asar.unpacked', 'build', 'remotion-bundle'),
    path.join(procResourcesPath, 'app.asar', 'build', 'remotion-bundle', moduleName),
    path.join(procResourcesPath, 'app.asar', 'build', 'remotion-bundle'),
    path.join(procResourcesPath, 'build', 'remotion-bundle', moduleName),
    path.join(procResourcesPath, 'build', 'remotion-bundle'),
    exeDir ? path.join(exeDir, 'resources', 'app.asar.unpacked', 'build', 'remotion-bundle', moduleName) : '',
    exeDir ? path.join(exeDir, 'resources', 'build', 'remotion-bundle', moduleName) : '',
    path.join(__dirname, '..', '..', 'build', 'remotion-bundle', moduleName),
    path.join(__dirname, '..', '..', 'build', 'remotion-bundle'),
    path.join(__dirname, '..', 'build', 'remotion-bundle', moduleName),
    path.join(__dirname, '..', 'build', 'remotion-bundle'),
    path.resolve(ROOT_DIR, 'build/remotion-bundle', moduleName),
    path.resolve(ROOT_DIR, 'build/remotion-bundle'),
  ].filter(Boolean) as string[];

  for (const bDir of builtInBundleDirs) {
    if (isRemotionBundleValid(bDir, moduleName)) {
      return bDir;
    }
  }
  return null;
}

/**
 * 确保对应视频模块的 Remotion 渲染核心目录就绪
 * 比如 CompareEnglishWord -> ./BundledCodeCache/CompareEnglishWord
 *      ApCalculusMCQ      -> ./BundledCodeCache/ApCalculusMCQ
 */
function ensureRemotionBundle(forceRebuild = false, moduleName: string = 'CompareEnglishWord'): Promise<string> {
  const targetCacheDir = getBundleCacheDir(moduleName);
  const indexHtml = path.join(targetCacheDir, 'index.html');
  const cacheBundleJs = path.join(targetCacheDir, 'bundle.js');
  const builtinDir = getBuiltinBundleDir(moduleName);

  // 若存在内置预编译包，且当前缓存的 bundle.js 大小与内置包不一致，说明内置包已更新或本地缓存已损坏，自动清理重建
  let cacheStale = false;
  if (builtinDir && fs.existsSync(cacheBundleJs)) {
    try {
      const builtinSize = fs.statSync(path.join(builtinDir, 'bundle.js')).size;
      const cacheSize = fs.statSync(cacheBundleJs).size;
      if (builtinSize > 0 && Math.abs(builtinSize - cacheSize) > 0) {
        cacheStale = true;
      }
    } catch (_) {}
  }

  if (!forceRebuild && !cacheStale && isRemotionBundleValid(targetCacheDir, moduleName)) {
    log(localizeScriptLog(`⚡ 检测到已有 [${moduleName}] Remotion 渲染核心缓存 (4.0.534): ${targetCacheDir}，直接复用免打包`), 'green');
    return Promise.resolve(targetCacheDir);
  } else if (!forceRebuild && (fs.existsSync(indexHtml) || cacheStale)) {
    log(localizeScriptLog(`🧹 检测到 [${moduleName}] Remotion 缓存版本过期或不完整，自动清理并刷新: ${targetCacheDir}`), 'yellow');
    try { fs.rmSync(targetCacheDir, { recursive: true, force: true }); } catch (_) {}
  }

  // 1. 优先从安装包内置资源或自身工程 build/remotion-bundle 加载（完全无外部源码依赖）
  if (builtinDir) {
    log(localizeScriptLog(`📦 检测到客户端内置预编译 Remotion 渲染核心 (${builtinDir})，正在注入 [${moduleName}] 运行缓存...`), 'green');
    try {
      if (!fs.existsSync(targetCacheDir)) {
        fs.mkdirSync(targetCacheDir, { recursive: true });
      }
      copyDirSafe(builtinDir, targetCacheDir);
      if (fs.existsSync(indexHtml) && isRemotionBundleValid(targetCacheDir, moduleName)) {
        log(localizeScriptLog(`✅ [${moduleName}] 内置 Remotion 渲染核心固化就绪: ${targetCacheDir}，免源码秒级执行！`), 'green');
        return Promise.resolve(targetCacheDir);
      }
    } catch (cpErr: any) {
      log(localizeScriptLog(`⚠️ 复制内置资源警告: ${cpErr.message}，直接挂载内置核心路径使用`), 'yellow');
      return Promise.resolve(builtinDir);
    }
  }

  // 2. 源码环境动态编译：若存在 src/index.ts，优先通过 Remotion CLI 打包生成最新专属核心
  const srcEntryPoint = path.resolve(ROOT_DIR, 'src/index.ts');
  if (fs.existsSync(srcEntryPoint)) {
    log(localizeScriptLog(`⚙️ 正在通过 Remotion CLI 编译 [${moduleName}] 专属渲染核心: ${targetCacheDir}...`), 'blue');
    try {
      if (!fs.existsSync(targetCacheDir)) {
        fs.mkdirSync(targetCacheDir, { recursive: true });
      }
      const executor = getRemotionExecutor();
      const bundleArgs = [...executor.baseArgs, 'bundle', srcEntryPoint, `--out-dir=${targetCacheDir}`, '--disable-web-security'];
      const buildRes = spawnSync(executor.command, bundleArgs, {
        cwd: ROOT_DIR,
        shell: !executor.isNode,
        stdio: 'inherit',
        env: {
          ...process.env,
          NODE_PATH: buildEnhancedNodePath(),
        },
      });
      if (buildRes.status === 0 && isRemotionBundleValid(targetCacheDir, moduleName)) {
        log(localizeScriptLog(`✅ [${moduleName}] Remotion 渲染核心编译成功: ${targetCacheDir}`), 'green');
        return Promise.resolve(targetCacheDir);
      }
    } catch (bundleErr: any) {
      log(localizeScriptLog(`⚠️ 动态编译 Remotion 核心失败: ${bundleErr.message}`), 'yellow');
    }
  }

  // 3. 独立模板快速派生机制：若已有基础 bundle 缓存且包含多模板代码，快速派生至专属模块目录
  const fallbackBaseDir = path.resolve(ROOT_DIR, 'BundledCodeCache', 'CompareEnglishWord');
  if (moduleName !== 'CompareEnglishWord' && isRemotionBundleValid(fallbackBaseDir, moduleName)) {
    log(localizeScriptLog(`📦 正在从已有核心包派生 [${moduleName}] 专属缓存目录: ${targetCacheDir}...`), 'blue');
    try {
      if (!fs.existsSync(targetCacheDir)) {
        fs.mkdirSync(targetCacheDir, { recursive: true });
      }
      copyDirSafe(fallbackBaseDir, targetCacheDir);
      // 清除专属缓存中的旧模块静态媒体资源目录，确保微积分缓存干净独立
      const dirtySub = path.join(targetCacheDir, 'CompareEnglishWord');
      if (fs.existsSync(dirtySub)) {
        try { fs.rmSync(dirtySub, { recursive: true, force: true }); } catch (_) {}
      }
      if (isRemotionBundleValid(targetCacheDir, moduleName)) {
        log(localizeScriptLog(`✅ 成功就绪 [${moduleName}] 专属渲染核心缓存: ${targetCacheDir}`), 'green');
        return Promise.resolve(targetCacheDir);
      }
    } catch (deriveErr: any) {
      log(localizeScriptLog(`⚠️ 派生专属缓存跳过: ${deriveErr.message}`), 'yellow');
    }
  }

  // 若运行缓存与内置包均未检测到，报告核心组件状态
  const errMsg = localizeScriptLog(`❌ 客户端视频渲染核心组件缺失，未检测到 [${moduleName}] 预编译包。请重新安装客户端以恢复渲染功能。`);
  log(errMsg, 'red');
  return Promise.reject(new Error(errMsg));
}

/**
 *   Remotion   Web   (bundleTarget)   ( 、 、 )
 * 读取 .env / .env.desktop 中的 NEXT_PUBLIC_DOWNLOAD_BASE_URL
 *   bundleTarget/CompareEnglishWord/...，  (http:// localhost:3000)  404
 */
async function ensureBundleStaticAssets(bundleTarget: string, cleanFolder?: string): Promise<void> {
  const downloadBaseUrl = getCdnDomain().replace(/\/+$/, '');

  // Remotion CLI 本地静态服务根目录为 bundleTarget/public (若存在) 或 bundleTarget
  const targetDirs = [path.join(bundleTarget, 'CompareEnglishWord')];
  const publicDir = path.join(bundleTarget, 'public');
  if (fs.existsSync(publicDir)) {
    targetDirs.push(path.join(publicDir, 'CompareEnglishWord'));
  }

  for (const cewDir of targetDirs) {
    if (!fs.existsSync(cewDir)) {
      fs.mkdirSync(cewDir, { recursive: true });
    }
  }

  // 针对主目录执行下载
  const primaryDir = targetDirs[0];
  const downloads: Promise<boolean>[] = [];

  // 1. 公共音频: <NEXT_PUBLIC_DOWNLOAD_BASE_URL>/CompareEnglishWord/background.mp3
  const bgmDest = path.join(primaryDir, 'background.mp3');
  const bgmUrl = `${downloadBaseUrl}/CompareEnglishWord/background.mp3`;
  downloads.push(downloadFile(bgmUrl, bgmDest, 1000));

  // 2. 底图素材: <NEXT_PUBLIC_DOWNLOAD_BASE_URL>/CompareEnglishWord/style01/01.png ~ 06.png (以及 style02)
  for (const style of ['style01', 'style02']) {
    const styleDir = path.join(primaryDir, style);
    if (!fs.existsSync(styleDir)) {
      fs.mkdirSync(styleDir, { recursive: true });
    }
    for (let i = 1; i <= 6; i++) {
      const filename = `0${i}.png`;
      const imgDest = path.join(styleDir, filename);
      const imgUrl = `${downloadBaseUrl}/CompareEnglishWord/${style}/${filename}`;
      downloads.push(downloadFile(imgUrl, imgDest, 500));
    }
  }

  // 3. 任务素材: 01.png, 02.png, audio_en.mp3
  if (cleanFolder) {
    const taskDir = path.join(primaryDir, cleanFolder);
    if (!fs.existsSync(taskDir)) {
      fs.mkdirSync(taskDir, { recursive: true });
    }
    const cdnFolderUrl = `${downloadBaseUrl}/CompareEnglishWord/${cleanFolder}`;
    downloads.push(downloadFile(`${cdnFolderUrl}/01.png`, path.join(taskDir, '01.png'), 1000));
    downloads.push(downloadFile(`${cdnFolderUrl}/02.png`, path.join(taskDir, '02.png'), 1000));
    downloads.push(downloadFile(`${cdnFolderUrl}/audio_en.mp3`, path.join(taskDir, 'audio_en.mp3'), 2000));
  }

  await Promise.all(downloads);

  // 若存在 public 目录，同步至 public/CompareEnglishWord，确保 Remotion 本地 Web 服务器 (http://localhost:3000) 100% 命中静态资源
  if (targetDirs.length > 1) {
    const publicCewDir = targetDirs[1];
    try {
      copyDirSafe(primaryDir, publicCewDir);
    } catch (_) {}
  }
}

let globalAdaptiveConcurrency: number | null = null;
const OOM_ERROR_REGEX = /out of memory|ran out of memory|decrease the concurrency|memory or disk space|malloc.*failed|failed to allocate|quit with code 3752568763|generic error in an external library|ERR_INSUFFICIENT_RESOURCES|Target closed|Page\.bringToFront/i;

async function executeRemotionRender(
  outputFile: string,
  props: Record<string, any>,
  concurrency?: number | string,
  compositionId: string = 'CompareEnglishWord',
  moduleName: string = 'CompareEnglishWord'
): Promise<void> {
  // 确保对应视频模块的 Remotion 渲染包已就绪
  const bundleTarget = await ensureRemotionBundle(false, moduleName);

  // 仅在 CompareEnglishWord 渲染时同步专用本地静态素材
  if (moduleName === 'CompareEnglishWord' || compositionId === 'CompareEnglishWord') {
    log(localizeScriptLog(`📥 正在同步 Remotion 本地静态素材 (${getCdnDomain()}/CompareEnglishWord)...`), 'gray');
    await ensureBundleStaticAssets(bundleTarget, props.folder);
  }

  return new Promise((resolve, reject) => {
    const outputDir = path.dirname(outputFile);
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }
    const propsFilePath = path.join(outputDir, `render_props_${props.lang || 'default'}.json`);
    fs.writeFileSync(propsFilePath, JSON.stringify(props, null, 2), 'utf-8');

    const executor = getRemotionExecutor();
    const args = [
      ...executor.baseArgs,
      'render',
      bundleTarget,
      compositionId,
      outputFile,
      `--props=${propsFilePath}`,
      '--disable-web-security',
      '--log=info',
    ];

    // Windows 优化 ANGLE 与共享内存；Linux / macOS 设置沙箱及共享内存
    if (process.platform === 'win32') {
      args.push('--gl=angle');
      args.push('--chromium-options=--disable-dev-shm-usage');
    } else if (process.platform === 'linux') {
      args.push('--chromium-options=--no-sandbox,--disable-setuid-sandbox,--disable-dev-shm-usage');
    } else {
      args.push('--chromium-options=--disable-dev-shm-usage');
    }

    const defaultConcurrency = '2';
    const finalConcurrency = concurrency || defaultConcurrency;
    args.push(`--concurrency=${finalConcurrency}`);

    log(localizeScriptLog(`🚀 执行渲染命令 (并发: ${finalConcurrency}x): ${executor.command} ${args.join(' ')}`), 'gray');

    const extraPaths: string[] = [];
    const procResources = (process as any).resourcesPath || '';
    const remotionBaseDirs = [
      path.join(procResources, 'app.asar.unpacked', 'node_modules', '@remotion'),
      path.join(__dirname, '..', 'node_modules', '@remotion'),
      path.join(process.cwd(), 'node_modules', '@remotion'),
    ];

    for (const baseDir of remotionBaseDirs) {
      if (fs.existsSync(baseDir)) {
        try {
          const entries = fs.readdirSync(baseDir);
          for (const entry of entries) {
            if (entry.startsWith('compositor-')) {
              extraPaths.push(path.join(baseDir, entry));
            }
          }
        } catch {}
      }
    }

    const currentPath = process.env.PATH || process.env.Path || '';
    const newPath = [...extraPaths, currentPath].filter(Boolean).join(path.delimiter);

    const sharedAppDir = process.env.APPDATA
      ? path.join(process.env.APPDATA, 'shortvideo')
      : (process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Application Support', 'shortvideo')
        : path.join(os.homedir(), '.shortvideo'));

    if (!fs.existsSync(sharedAppDir)) {
      try { fs.mkdirSync(sharedAppDir, { recursive: true }); } catch (_) {}
    }

    const globalRemotionDir = path.join(sharedAppDir, '.remotion');
    const localRemotionDir = path.join(outputDir, '.remotion');
    if (!fs.existsSync(globalRemotionDir) && fs.existsSync(localRemotionDir)) {
      try {
        log(localizeScriptLog(`⚡ 检测到本地历史 Chromium 缓存，正在提升至全局共享目录: ${globalRemotionDir}`), 'green');
        fs.cpSync(localRemotionDir, globalRemotionDir, { recursive: true });
      } catch (_) {}
    }

    const proc = spawn(executor.command, args, {
      cwd: sharedAppDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: !executor.isNode,
      windowsHide: true,
      env: {
        ...process.env,
        ...(executor.isNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        NODE_PATH: buildEnhancedNodePath(),
        PATH: newPath,
        Path: newPath,
        PUPPETEER_DISABLE_DEV_SHM_USAGE: 'true',
        // 确保 Remotion 渲染内 Chromium 使用绝对 CDN 地址加载图片，而非退化为 localhost:3000
        NEXT_PUBLIC_DOWNLOAD_BASE_URL: process.env.NEXT_PUBLIC_DOWNLOAD_BASE_URL || getCdnDomain(),
        DOWNLOAD_BASE_URL: process.env.DOWNLOAD_BASE_URL || getCdnDomain(),
      },
    });

    let lastIsProgress = false;
    let stdoutBuffer = '';
    let isOomError = false;
    let hasLoggedOomWarning = false;
    const recentErrorLines: string[] = [];

    // 过滤掉内部 FFmpeg 与浏览器崩溃时倾泻的大量底层编译配置、模块版本、以及堆栈调试杂音
    const NOISY_FFMPEG_LOG_REGEX = /^(?:ffmpeg version|built with|configuration:\s*--prefix|libavutil|libavcodec|libavformat|libavdevice|libavfilter|libswscale|libswresample|libpostproc|\[swscaler\s*@|\[libx264\s*@|\[vost#|\[vf#|\[out#|Conversion failed!|Nothing was written into output file|Terminating thread with return code|Task finished with error code|at renderFramesProc|at async renderFrameWithOptionToReject|Error:\s*FFmpeg quit with code|x264\s*\[error\]:\s*malloc.*failed|.*net::ERR_INSUFFICIENT_RESOURCES|.*ProtocolError:\s*Protocol error|.*Target closed|.*remotion\.dev\/docs\/target-closed)/i;

    const processLogChunk = (chunk: Buffer | string) => {
      stdoutBuffer += chunk.toString('utf-8');
      const lines = stdoutBuffer.split(/[\r\n]+/);
      stdoutBuffer = lines.pop() || '';

      for (const line of lines) {
        const trimmedLine = line.trim();
        if (!trimmedLine) continue;

        if (OOM_ERROR_REGEX.test(trimmedLine)) {
          isOomError = true;
          if (!hasLoggedOomWarning) {
            hasLoggedOomWarning = true;
            if (lastIsProgress) {
              process.stdout.write('\n');
              lastIsProgress = false;
            }
            log(localizeScriptLog('⚠️ [内存告警] 2x 并发下系统资源受限 (ERR_INSUFFICIENT_RESOURCES / malloc failed)'), 'yellow');
          }
        }

        // 收集关键错误特征行用于智能熔断分类判定
        if (
          /error|exception|referenceerror|typeerror|syntaxerror|inputrange/i.test(trimmedLine) &&
          !NOISY_FFMPEG_LOG_REGEX.test(trimmedLine)
        ) {
          recentErrorLines.push(trimmedLine);
          if (recentErrorLines.length > 10) recentErrorLines.shift();
        }

        // 屏蔽 FFmpeg 崩溃时底层的冗长日志输出
        if (
          NOISY_FFMPEG_LOG_REGEX.test(trimmedLine) ||
          trimmedLine.includes('LaTeX-incompatible input') ||
          trimmedLine.includes('unicodeTextInMathMode')
        ) {
          continue;
        }

        const progressMatch = trimmedLine.match(/Rendered\s+(\d+)\/(\d+)(?:,\s*time remaining:\s*([0-9a-zA-Z\s]+))?/i);
        if (progressMatch) {
          const cur = parseInt(progressMatch[1], 10);
          const tot = parseInt(progressMatch[2], 10);
          const eta = progressMatch[3] ? ` | 剩余预计: ${progressMatch[3].trim()}` : '';
          const pct = ((cur / tot) * 100).toFixed(1);
          const progLine = localizeScriptLog(`⏳ 渲染进度: ${pct}% (${cur}/${tot} 帧)${eta}`);

          if (process.stdout.isTTY) {
            process.stdout.write(`\r\x1b[K${progLine}`);
          } else {
            if (cur === 1 || cur === tot || cur % 50 === 0) {
              process.stdout.write(`${progLine}\n`);
            }
          }
          lastIsProgress = true;
        } else {
          if (lastIsProgress) {
            process.stdout.write('\n');
            lastIsProgress = false;
          }
          process.stdout.write(trimmedLine + '\n');
        }
      }
    };

    proc.stdout?.on('data', processLogChunk);
    proc.stderr?.on('data', processLogChunk);

    proc.on('close', (code) => {
      if (stdoutBuffer.trim()) {
        if (OOM_ERROR_REGEX.test(stdoutBuffer)) {
          isOomError = true;
          if (!hasLoggedOomWarning) {
            hasLoggedOomWarning = true;
            if (lastIsProgress) {
              process.stdout.write('\n');
              lastIsProgress = false;
            }
            log(localizeScriptLog('⚠️ [内存告警] 2x 并发下系统资源受限 (ERR_INSUFFICIENT_RESOURCES / malloc failed)'), 'yellow');
          }
        }
        if (!NOISY_FFMPEG_LOG_REGEX.test(stdoutBuffer.trim())) {
          if (lastIsProgress) process.stdout.write('\n');
          process.stdout.write(stdoutBuffer.trim() + '\n');
          lastIsProgress = false;
        }
      } else if (lastIsProgress) {
        process.stdout.write('\n');
      }
      if (code === 0) {
        resolve();
      } else {
        const errorDetail = recentErrorLines.filter(Boolean).join('\n');
        const defaultMsg = localizeScriptLog(`Remotion 渲染进程异常退出，状态码: ${code}`);
        const errorMsg = isOomError
          ? localizeScriptLog('检测到渲染内存不足 (Out of memory / malloc failed)')
          : (errorDetail || defaultMsg);
        const err: any = new Error(errorMsg);
        err.isOom = isOomError;
        err.exitCode = code;
        err.errorSnippet = errorDetail;
        reject(err);
      }
    });

    proc.on('error', (err) => {
      reject(err);
    });
  });
}

async function renderVideoWithRemotion(
  outputFile: string,
  props: Record<string, any>,
  concurrency?: number | string,
  compositionId: string = 'CompareEnglishWord',
  moduleName: string = 'CompareEnglishWord'
): Promise<void> {
  const defaultConcurrency = '2';
  const initialConcurrency = globalAdaptiveConcurrency ?? (concurrency || defaultConcurrency);
  try {
    await executeRemotionRender(outputFile, props, initialConcurrency, compositionId, moduleName);
  } catch (err: any) {
    const isOom = Boolean(err?.isOom) || OOM_ERROR_REGEX.test(err?.message || '');
    const currentNum = Number(initialConcurrency);
    if (isOom && currentNum > 1) {
      globalAdaptiveConcurrency = 1;
      log(localizeScriptLog(`⚠️ 检测到渲染内存不足 (Out of memory / malloc failed)，正在自动降级并发度为 1x 并重新尝试渲染...`), 'yellow');
      if (fs.existsSync(outputFile)) {
        try { fs.unlinkSync(outputFile); } catch {}
      }
      try {
        await executeRemotionRender(outputFile, props, 1, compositionId, moduleName);
        log(localizeScriptLog(`✅ 降级并发度 1x 重新渲染成功!`), 'green');
        return;
      } catch (retryErr: any) {
        const msg = retryErr?.message || String(retryErr);
        throw new Error(localizeScriptLog(`降级并发重试渲染仍然失败: ${msg}`));
      }
    }
    throw err;
  }
}

export interface RenderWorkerOptions {
  skipUpload?: boolean;
  concurrency?: number | string;
  lang?: string;
  scope?: 'current_user' | 'all_users';
}

/**
 * 专门处理微积分 AP Calculus MCQ 视频渲染流水线
 * 包含：中文视频渲染 (ApCalculusMCQ-Demo-ZH) 与 英文视频渲染 (ApCalculusMCQ-Demo-EN) 双版本自动生产与上云
 */

/**
 * 安全校验并解析用于 Remotion 渲染的音频地址，彻底杜绝相对占位符导致 404 挂掉
 */
function resolveSafeAudioForRender(rawAudioUrl: any, bundleDirName: string): string | undefined {
  if (!rawAudioUrl || typeof rawAudioUrl !== 'string') return undefined;
  const s = rawAudioUrl.trim();
  if (!s) return undefined;
  if (s.startsWith('http://') || s.startsWith('https://')) return s;
  if (/^[a-zA-Z]:\\/.test(s) && fs.existsSync(s)) return s;
  const cleanRel = s.replace(/^[/\\]+/, '').replace(/^public[/\\]+/, '');
  try {
    const bundleCache = getBundleCacheDir(bundleDirName);
    const localInBundle = path.join(bundleCache, 'public', cleanRel);
    if (fs.existsSync(localInBundle)) return s;
  } catch (_) {}
  try {
    const localInWorkspace = path.join(__dirname, '..', 'public', cleanRel);
    if (fs.existsSync(localInWorkspace)) return s;
  } catch (_) {}
  return undefined;
}

/**
 * 智能挑选最佳有效音轨：优先挑选合法 CDN 远程链接或真实本地文件，杜绝相对假路径遮挡真实音频
 */
function pickBestAudioForRender(candidates: any[], bundleDirName: string): string | undefined {
  // 1. 优先在候选列表中寻找真实可用的远程 CDN 或真实存在的本地绝对路径
  for (const c of candidates) {
    if (!c || typeof c !== 'string') continue;
    const s = c.trim();
    if (s.startsWith('http://') || s.startsWith('https://')) return s;
    if (/^[a-zA-Z]:\\/.test(s) && fs.existsSync(s)) return s;
  }
  // 2. 其次通过 resolveSafeAudioForRender 验证本地或缓存中的文件
  for (const c of candidates) {
    if (!c || typeof c !== 'string') continue;
    const safe = resolveSafeAudioForRender(c, bundleDirName);
    if (safe) return safe;
  }
  return undefined;
}

/**
 * 专门处理微积分 AP Calculus FRQ 视频渲染流水线
 * 包含：中文视频渲染 (ApCalculusFRQ-Demo-ZH) 与 英文视频渲染 (ApCalculusFRQ-Demo-EN) 双版本自动生产与上云
 */
async function processApCalculusFRQTask(
  task: any,
  baseUrl: string,
  options: RenderWorkerOptions = {}
) {
  const taskId = task.videoId || task.id;
  const rawFolder = (task.folderPath || '').trim();
  const cleanFolder = rawFolder
    .replace(/^\/+|\/+$/g, '')
    .replace(/^ApCalculusFRQ\//i, '') || `task_${taskId}`;

  const rawEmail = (task.userEmail || '').trim();
  const safeUserEmail = rawEmail
    ? rawEmail.replace(/[\\/:*?"<>|]/g, '_')
    : 'default_user';

  let rawVideoName = cleanFolder;
  if (!rawVideoName) {
    rawVideoName = (task.title || '').trim() || `frq_${taskId}`;
  }
  const safeVideoName = path.basename(rawVideoName)
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_');

  const baseOutputDir = resolveBaseOutputDir();
  const outputDir = path.join(baseOutputDir, 'ApCalculusFRQ', safeUserEmail, safeVideoName);
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  log(`\n============================================================`, 'blue');
  log(localizeScriptLog(`🎬 [微积分 FRQ] 开始渲染任务: [${taskId}] ${safeVideoName}`), 'blue');
  log(localizeScriptLog(`📂 本地输出目录: ${outputDir}`), 'gray');
  log(`============================================================`, 'blue');

  // 解析 summaryData
  let questionData: any = task.summaryData;
  if (typeof questionData === 'string') {
    try {
      questionData = JSON.parse(questionData);
    } catch (_) {
      questionData = {};
    }
  } else {
    questionData = { ...(questionData || {}) };
  }

  // 确保获取云端最新最完整的微积分 FRQ 题目结构与时间戳数据
  try {
    const summaryCdnUrl = `${getCdnDomain()}/ApCalculusFRQ/${cleanFolder}/summary.json?_t=${Date.now()}`;
    const sRes = await fetch(summaryCdnUrl, { signal: AbortSignal.timeout(10000) });
    if (sRes.ok) {
      const remoteData = await sRes.json();
      if (remoteData && typeof remoteData === 'object') {
        questionData = {
          ...questionData,
          ...remoteData,
          audio_src_zh: remoteData.audio_src_zh || questionData.audio_src_zh || '',
          audio_src_en: remoteData.audio_src_en || questionData.audio_src_en || '',
          audio_src: remoteData.audio_src || questionData.audio_src || '',
          total_duration_frames: remoteData.total_duration_frames || questionData.total_duration_frames,
          totalDurationFrames: remoteData.totalDurationFrames || questionData.totalDurationFrames,
        };
        log(localizeScriptLog(`📥 已从云端同步最新微积分 FRQ 剧本与时间戳数据 (summary.json)`), 'gray');
      }
    } else {
      const origCdnUrl = `${getCdnDomain()}/ApCalculusFRQ/${cleanFolder}/original.json?_t=${Date.now()}`;
      const oRes = await fetch(origCdnUrl, { signal: AbortSignal.timeout(10000) });
      if (oRes.ok) {
        const oData = await oRes.json();
        if (oData && typeof oData === 'object') {
          questionData = { ...questionData, ...oData };
          log(localizeScriptLog(`📥 已从云端同步最新微积分 FRQ 原始数据 (original.json)`), 'gray');
        }
      }
    }
  } catch (_) { }

  const taskRenderLangs: string[] = Array.isArray(questionData.renderLangs)
    ? questionData.renderLangs
    : Array.isArray(task.summaryData?.renderLangs)
    ? task.summaryData.renderLangs
    : ['zh', 'en'];

  const specifiedLang = (options.lang || '').trim().toLowerCase();
  const shouldRenderZh = !specifiedLang || specifiedLang === 'all' || specifiedLang === 'zh' || taskRenderLangs.includes('zh');
  const shouldRenderEn = !specifiedLang || specifiedLang === 'all' || specifiedLang === 'en' || taskRenderLangs.includes('en');

  const zhOutputFile = path.join(outputDir, `${safeVideoName}_zh.mp4`);
  const enOutputFile = path.join(outputDir, `${safeVideoName}_en.mp4`);

  // 1. 渲染中文版本 (使用微积分专属核心缓存 BundledCodeCache/ApCalculusFRQ)
  if (shouldRenderZh) {
    log(localizeScriptLog(`\n[1/2] 正在渲染中文视频 (ApCalculusFRQ-Demo-ZH)...`), 'blue');
    const zhAudio = pickBestAudioForRender([
      task.audioPath && !task.audioPath.includes('_en_') && !task.audioPath.includes('_en.') ? task.audioPath : undefined,
      questionData.audio_src_zh,
      questionData.meta?.audio_src_zh,
      questionData.audio_src && !questionData.audio_src.includes('_en_') && !questionData.audio_src.includes('_en.') ? questionData.audio_src : undefined,
    ], 'ApCalculusFRQ');
    if (zhAudio) {
      questionData.audio_src_zh = zhAudio;
      questionData.audio_src = zhAudio;
      if (questionData.meta) questionData.meta.audio_src_zh = zhAudio;
    } else {
      delete questionData.audio_src_zh;
      delete questionData.audio_src;
      if (questionData.meta) delete questionData.meta.audio_src_zh;
    }
    const zhProps = {
      question: questionData,
      lang: 'zh',
      showAudio: Boolean(zhAudio),
      audioSrc: zhAudio,
    };
    await renderVideoWithRemotion(zhOutputFile, zhProps, options.concurrency, 'ApCalculusFRQ-Demo-ZH', 'ApCalculusFRQ');
    log(localizeScriptLog(`✅ 中文视频渲染完成: ${zhOutputFile}`), 'green');
  }

  // 2. 渲染英文版本 (使用微积分专属核心缓存 BundledCodeCache/ApCalculusFRQ)
  if (shouldRenderEn) {
    log(localizeScriptLog(`\n[2/2] 正在渲染英文视频 (ApCalculusFRQ-Demo-EN)...`), 'blue');
    const rawEnAudioCandidates = [
      (task as any).audioPathEn,
      task.audioPath && !task.audioPath.includes('_zh_') && !task.audioPath.includes('_zh.') && (task.audioPath.includes('_en_') || task.audioPath.includes('_en.')) ? task.audioPath : undefined,
      questionData.audio_src_en,
      questionData.meta?.audio_src_en,
      questionData.audio_src && !questionData.audio_src.includes('_zh_') && !questionData.audio_src.includes('_zh.') ? questionData.audio_src : undefined,
    ];
    const enAudio = pickBestAudioForRender(rawEnAudioCandidates, 'ApCalculusFRQ');
    if (enAudio) {
      questionData.audio_src_en = enAudio;
      if (questionData.meta) questionData.meta.audio_src_en = enAudio;
    } else {
      delete questionData.audio_src_en;
      delete questionData.audio_src;
      if (questionData.meta) delete questionData.meta.audio_src_en;
    }
    const enProps = {
      question: questionData,
      lang: 'en',
      showAudio: Boolean(enAudio),
      audioSrc: enAudio,
    };
    await renderVideoWithRemotion(enOutputFile, enProps, options.concurrency, 'ApCalculusFRQ-Demo-EN', 'ApCalculusFRQ');
    log(localizeScriptLog(`✅ 英文视频渲染完成: ${enOutputFile}`), 'green');
  }

  // 3. 上传视频
  const uploadedVideos: Record<string, string> = {};
  let primaryCdnUrl = '';
  let primarySize = 0;

  if (fs.existsSync(zhOutputFile)) {
    primarySize = fs.statSync(zhOutputFile).size;
  } else if (fs.existsSync(enOutputFile)) {
    primarySize = fs.statSync(enOutputFile).size;
  }

  if (options.skipUpload) {
    log(localizeScriptLog(`⏩ 跳过云端上传 (--skip-upload)`), 'gray');
    if (shouldRenderZh && fs.existsSync(zhOutputFile)) {
      primaryCdnUrl = zhOutputFile;
      uploadedVideos['zh'] = zhOutputFile;
    }
    if (shouldRenderEn && fs.existsSync(enOutputFile)) {
      if (!primaryCdnUrl) primaryCdnUrl = enOutputFile;
      uploadedVideos['en'] = enOutputFile;
    }
  } else {
    // 上传中文视频
    if (shouldRenderZh && fs.existsSync(zhOutputFile)) {
      log(localizeScriptLog(`\n☁️ 正在上传中文视频...`), 'blue');
      let zhCdn = '';
      if (HAS_R2_CONFIG) {
        const r2Key = `ApCalculusFRQ/${cleanFolder}/${safeVideoName}_zh.mp4`;
        await retryOperation(
          async () => {
            const res = await uploadToR2(r2Key, fs.readFileSync(zhOutputFile), 'video/mp4');
            if (!res.success) {
              throw new Error(res.error || localizeScriptLog('R2 上传接口返回失败'));
            }
            zhCdn = res.url || `${getCdnDomain()}/${r2Key}`;
            return res;
          },
          3,
          2500,
          localizeScriptLog(`R2 微积分 FRQ 中文视频上传`)
        );
      } else {
        const res = await uploadVideoViaServerProxy(
          baseUrl,
          taskId,
          'zh',
          zhOutputFile,
          `${safeVideoName}_zh.mp4`,
          task.folderPath,
          CURRENT_AUTH_TOKEN,
          !shouldRenderEn,
          'ap-calculus-frq'
        );
        if (res.success && res.cdnUrl) zhCdn = res.cdnUrl;
      }
      if (zhCdn) {
        uploadedVideos['zh'] = zhCdn;
        primaryCdnUrl = zhCdn;
        log(localizeScriptLog(`✅ 中文视频上传成功: ${zhCdn}`), 'green');
      }
    }

    // 上传英文视频
    if (shouldRenderEn && fs.existsSync(enOutputFile)) {
      log(localizeScriptLog(`\n☁️ 正在上传英文视频...`), 'blue');
      let enCdn = '';
      if (HAS_R2_CONFIG) {
        const r2Key = `ApCalculusFRQ/${cleanFolder}/${safeVideoName}_en.mp4`;
        await retryOperation(
          async () => {
            const res = await uploadToR2(r2Key, fs.readFileSync(enOutputFile), 'video/mp4');
            if (!res.success) {
              throw new Error(res.error || localizeScriptLog('R2 上传接口返回失败'));
            }
            enCdn = res.url || `${getCdnDomain()}/${r2Key}`;
            return res;
          },
          3,
          2500,
          localizeScriptLog(`R2 微积分 FRQ 英文视频上传`)
        );
      } else {
        const res = await uploadVideoViaServerProxy(
          baseUrl,
          taskId,
          'en',
          enOutputFile,
          `${safeVideoName}_en.mp4`,
          task.folderPath,
          CURRENT_AUTH_TOKEN,
          true,
          'ap-calculus-frq'
        );
        if (res.success && res.cdnUrl) enCdn = res.cdnUrl;
      }
      if (enCdn) {
        uploadedVideos['en'] = enCdn;
        if (!primaryCdnUrl) primaryCdnUrl = enCdn;
        log(localizeScriptLog(`✅ 英文视频上传成功: ${enCdn}`), 'green');
      }
    }
  }

  if (!primaryCdnUrl) {
    throw new Error(localizeScriptLog('微积分 FRQ 视频渲染产物未能成功生成或上传'));
  }

  // 4. 更新任务状态为已完成
  log(localizeScriptLog(`\n📝 正在更新微积分 FRQ 视频任务状态为已完成 (video_finished)...`), 'blue');
  const updateSuccess = await updateTaskStatus(
    baseUrl,
    taskId,
    'video_finished',
    primaryCdnUrl,
    task.folderPath,
    primarySize,
    uploadedVideos,
    CURRENT_AUTH_TOKEN,
    'ap-calculus-frq'
  );

  if (updateSuccess) {
    log(localizeScriptLog(`🎉 [微积分 FRQ] 任务 [${taskId}] 全部渲染与上传完成!`), 'green');
  } else {
    throw new Error(localizeScriptLog(`⚠️ [微积分 FRQ] 任务 [${taskId}] 视频已生成，但更新服务端状态失败`));
  }
}

async function processApCalculusTask(
  task: any,
  baseUrl: string,
  options: RenderWorkerOptions = {}
) {
  const taskId = task.videoId || task.id;
  const rawFolder = (task.folderPath || '').trim();
  const cleanFolder = rawFolder
    .replace(/^\/+|\/+$/g, '')
    .replace(/^ApCalculusMCQ\//i, '') || `task_${taskId}`;

  const rawEmail = (task.userEmail || '').trim();
  const safeUserEmail = rawEmail
    ? rawEmail.replace(/[\\/:*?"<>|]/g, '_')
    : 'default_user';

  let rawVideoName = cleanFolder;
  if (!rawVideoName) {
    rawVideoName = (task.title || '').trim() || `mcq_${taskId}`;
  }
  const safeVideoName = path.basename(rawVideoName)
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_');

  const baseOutputDir = resolveBaseOutputDir();
  const outputDir = path.join(baseOutputDir, 'ApCalculusMCQ', safeUserEmail, safeVideoName);
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  log(`\n============================================================`, 'blue');
  log(localizeScriptLog(`🎬 [微积分 MCQ] 开始渲染任务: [${taskId}] ${safeVideoName}`), 'blue');
  log(localizeScriptLog(`📂 本地输出目录: ${outputDir}`), 'gray');
  log(`============================================================`, 'blue');

  // 解析 summaryData
  let questionData: any = task.summaryData;
  if (typeof questionData === 'string') {
    try {
      questionData = JSON.parse(questionData);
    } catch (_) {
      questionData = {};
    }
  } else {
    questionData = { ...(questionData || {}) };
  }

  // 确保获取云端最新最完整的微积分题目结构与声学逐词对齐结果
  try {
    const summaryCdnUrl = `${getCdnDomain()}/ApCalculusMCQ/${cleanFolder}/summary.json?_t=${Date.now()}`;
    const sRes = await fetch(summaryCdnUrl, { signal: AbortSignal.timeout(10000) });
    if (sRes.ok) {
      const remoteData = await sRes.json();
      if (remoteData && typeof remoteData === 'object') {
        questionData = {
          ...questionData,
          ...remoteData,
          audio_src_zh: remoteData.audio_src_zh || questionData.audio_src_zh || '',
          audio_src_en: remoteData.audio_src_en || questionData.audio_src_en || '',
          audio_src: remoteData.audio_src || questionData.audio_src || '',
          total_duration_frames: remoteData.total_duration_frames || questionData.total_duration_frames,
          totalDurationFrames: remoteData.totalDurationFrames || questionData.totalDurationFrames,
        };
        log(localizeScriptLog(`📥 已从云端同步最新微积分剧本与时间戳数据 (summary.json)`), 'gray');
      }
    }
  } catch (_) { }

  const taskRenderLangs: string[] = Array.isArray(questionData.renderLangs)
    ? questionData.renderLangs
    : Array.isArray(task.summaryData?.renderLangs)
    ? task.summaryData.renderLangs
    : ['zh', 'en'];

  const specifiedLang = (options.lang || '').trim().toLowerCase();
  // 微积分 AP Calculus MCQ 模块支持中英双版本同时渲染：
  // 无论传入参数是否带有单一语言，只要任务本身要求双语渲染（或 options 未限定单一语言），就同时渲染中英文双版本
  const shouldRenderZh = !specifiedLang || specifiedLang === 'all' || specifiedLang === 'zh' || taskRenderLangs.includes('zh');
  const shouldRenderEn = !specifiedLang || specifiedLang === 'all' || specifiedLang === 'en' || taskRenderLangs.includes('en');

  const zhOutputFile = path.join(outputDir, `${safeVideoName}_zh.mp4`);
  const enOutputFile = path.join(outputDir, `${safeVideoName}_en.mp4`);

  // 1. 渲染中文版本 (使用微积分专属核心缓存 BundledCodeCache/ApCalculusMCQ)
  if (shouldRenderZh) {
    log(localizeScriptLog(`\n[1/2] 正在渲染中文视频 (ApCalculusMCQ-Demo-ZH)...`), 'blue');
    const zhAudio = pickBestAudioForRender([
      task.audioPath && !task.audioPath.includes('_en_') && !task.audioPath.includes('_en.') ? task.audioPath : undefined,
      questionData.audio_src_zh,
      questionData.meta?.audio_src_zh,
      questionData.audio_src && !questionData.audio_src.includes('_en_') && !questionData.audio_src.includes('_en.') ? questionData.audio_src : undefined,
    ], 'ApCalculusMCQ');
    if (zhAudio) {
      questionData.audio_src_zh = zhAudio;
      questionData.audio_src = zhAudio;
      if (questionData.meta) questionData.meta.audio_src_zh = zhAudio;
    } else {
      delete questionData.audio_src_zh;
      delete questionData.audio_src;
      if (questionData.meta) delete questionData.meta.audio_src_zh;
    }
    const zhProps = {
      question: questionData,
      lang: 'zh',
      showAudio: Boolean(zhAudio),
      audioSrc: zhAudio,
    };
    await renderVideoWithRemotion(zhOutputFile, zhProps, options.concurrency, 'ApCalculusMCQ-Demo-ZH', 'ApCalculusMCQ');
    log(localizeScriptLog(`✅ 中文视频渲染完成: ${zhOutputFile}`), 'green');
  }

  // 2. 渲染英文版本 (使用微积分专属核心缓存 BundledCodeCache/ApCalculusMCQ)
  if (shouldRenderEn) {
    log(localizeScriptLog(`\n[2/2] 正在渲染英文视频 (ApCalculusMCQ-Demo-EN)...`), 'blue');
    const rawEnAudioCandidates = [
      (task as any).audioPathEn,
      task.audioPath && !task.audioPath.includes('_zh_') && !task.audioPath.includes('_zh.') && (task.audioPath.includes('_en_') || task.audioPath.includes('_en.')) ? task.audioPath : undefined,
      questionData.audio_src_en,
      questionData.meta?.audio_src_en,
      questionData.audio_src && !questionData.audio_src.includes('_zh_') && !questionData.audio_src.includes('_zh.') ? questionData.audio_src : undefined,
    ];
    const enAudio = pickBestAudioForRender(rawEnAudioCandidates, 'ApCalculusMCQ');
    if (enAudio) {
      questionData.audio_src_en = enAudio;
      if (questionData.meta) questionData.meta.audio_src_en = enAudio;
    } else {
      delete questionData.audio_src_en;
      delete questionData.audio_src;
      if (questionData.meta) delete questionData.meta.audio_src_en;
    }
    const enProps = {
      question: questionData,
      lang: 'en',
      showAudio: Boolean(enAudio),
      audioSrc: enAudio,
    };
    await renderVideoWithRemotion(enOutputFile, enProps, options.concurrency, 'ApCalculusMCQ-Demo-EN', 'ApCalculusMCQ');
    log(localizeScriptLog(`✅ 英文视频渲染完成: ${enOutputFile}`), 'green');
  }

  // 3. 上传视频
  const uploadedVideos: Record<string, string> = {};
  let primaryCdnUrl = '';
  let primarySize = 0;

  if (fs.existsSync(zhOutputFile)) {
    primarySize = fs.statSync(zhOutputFile).size;
  } else if (fs.existsSync(enOutputFile)) {
    primarySize = fs.statSync(enOutputFile).size;
  }

  if (options.skipUpload) {
    log(localizeScriptLog(`⏩ 跳过云端上传 (--skip-upload)`), 'gray');
    if (shouldRenderZh && fs.existsSync(zhOutputFile)) {
      primaryCdnUrl = zhOutputFile;
      uploadedVideos['zh'] = zhOutputFile;
    }
    if (shouldRenderEn && fs.existsSync(enOutputFile)) {
      if (!primaryCdnUrl) primaryCdnUrl = enOutputFile;
      uploadedVideos['en'] = enOutputFile;
    }
  } else {
    // 上传中文视频
    if (shouldRenderZh && fs.existsSync(zhOutputFile)) {
      log(localizeScriptLog(`\n☁️ 正在上传中文视频...`), 'blue');
      let zhCdn = '';
      if (HAS_R2_CONFIG) {
        const r2Key = `ApCalculusMCQ/${cleanFolder}/${safeVideoName}_zh.mp4`;
        await retryOperation(
          async () => {
            const res = await uploadToR2(r2Key, fs.readFileSync(zhOutputFile), 'video/mp4');
            if (!res.success) {
              throw new Error(res.error || localizeScriptLog('R2 上传接口返回失败'));
            }
            zhCdn = res.url || `${getCdnDomain()}/${r2Key}`;
            return res;
          },
          3,
          2500,
          localizeScriptLog(`R2 微积分中文视频上传`)
        );
      } else {
        const res = await uploadVideoViaServerProxy(
          baseUrl,
          taskId,
          'zh',
          zhOutputFile,
          `${safeVideoName}_zh.mp4`,
          task.folderPath,
          CURRENT_AUTH_TOKEN,
          !shouldRenderEn, // 若不渲染英文，则中文为最终产物标记已完成
          'ap-calculus-mcq'
        );
        if (res.success && res.cdnUrl) zhCdn = res.cdnUrl;
      }
      if (zhCdn) {
        uploadedVideos['zh'] = zhCdn;
        primaryCdnUrl = zhCdn;
        log(localizeScriptLog(`✅ 中文视频上传成功: ${zhCdn}`), 'green');
      }
    }

    // 上传英文视频
    if (shouldRenderEn && fs.existsSync(enOutputFile)) {
      log(localizeScriptLog(`\n☁️ 正在上传英文视频...`), 'blue');
      let enCdn = '';
      if (HAS_R2_CONFIG) {
        const r2Key = `ApCalculusMCQ/${cleanFolder}/${safeVideoName}_en.mp4`;
        await retryOperation(
          async () => {
            const res = await uploadToR2(r2Key, fs.readFileSync(enOutputFile), 'video/mp4');
            if (!res.success) {
              throw new Error(res.error || localizeScriptLog('R2 上传接口返回失败'));
            }
            enCdn = res.url || `${getCdnDomain()}/${r2Key}`;
            return res;
          },
          3,
          2500,
          localizeScriptLog(`R2 微积分英文视频上传`)
        );
      } else {
        const res = await uploadVideoViaServerProxy(
          baseUrl,
          taskId,
          'en',
          enOutputFile,
          `${safeVideoName}_en.mp4`,
          task.folderPath,
          CURRENT_AUTH_TOKEN,
          true,
          'ap-calculus-mcq'
        );
        if (res.success && res.cdnUrl) enCdn = res.cdnUrl;
      }
      if (enCdn) {
        uploadedVideos['en'] = enCdn;
        if (!primaryCdnUrl) primaryCdnUrl = enCdn;
        log(localizeScriptLog(`✅ 英文视频上传成功: ${enCdn}`), 'green');
      }
    }
  }

  // 严谨校验：如果未成功获取主视频 URL，禁止标记已完成
  if (!primaryCdnUrl) {
    throw new Error(localizeScriptLog('微积分视频渲染产物未能成功生成或上传'));
  }

  // 4. 更新任务状态为已完成
  log(localizeScriptLog(`\n📝 正在更新微积分视频任务状态为已完成 (video_finished)...`), 'blue');
  const updateSuccess = await updateTaskStatus(
    baseUrl,
    taskId,
    'video_finished',
    primaryCdnUrl,
    task.folderPath,
    primarySize,
    uploadedVideos,
    CURRENT_AUTH_TOKEN,
    'ap-calculus-mcq'
  );

  if (updateSuccess) {
    log(localizeScriptLog(`🎉 [微积分 MCQ] 任务 [${taskId}] 全部渲染与上传完成!`), 'green');
  } else {
    throw new Error(localizeScriptLog(`⚠️ [微积分 MCQ] 任务 [${taskId}] 视频已生成，但更新服务端状态失败`));
  }
}

// ── 4. 单任务渲染调度 ────────────────────────────────────────────
async function processSingleTask(
  task: any,
  baseUrl: string,
  options: RenderWorkerOptions = {}
) {
    // 识别微积分 AP Calculus FRQ 模块任务并执行双语渲染流程
  if (detectTaskModule(task) === 'ap-calculus-frq') {
    return await processApCalculusFRQTask(task, baseUrl, options);
  }
  // 识别微积分 AP Calculus MCQ 模块任务并执行双语渲染流程
  if (detectTaskModule(task) === 'ap-calculus-mcq') {
    return await processApCalculusTask(task, baseUrl, options);
  }
  const taskId = task.videoId || task.id;
  const rawFolder = (task.folderPath || '').trim();
  const cleanFolder = rawFolder
    .replace(/^\/+|\/+$/g, '')
    .replace(/^CompareEnglishWord\//, '') || `${task.wordA}_${task.wordB}`;

  const wordA = (task.wordA || 'wordA').trim().toLowerCase();
  const wordB = (task.wordB || 'wordB').trim().toLowerCase();

  // 1.   ./out/CompareEnglishWord/ /
  // a)
  const rawEmail = (task.userEmail || '').trim();
  const safeUserEmail = rawEmail
    ? rawEmail.replace(/[\\/:*?"<>|]/g, '_')
    : 'default_user';

  // b)   (  cleanFolder，  101_mountain_hill，  title  )
  let rawVideoName = cleanFolder;
  if (!rawVideoName) {
    rawVideoName = (task.title || '').trim() || `${wordA}-${wordB}`;
  }
  // ，
  const safeVideoName = path.basename(rawVideoName)
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_');

  // c)  （ ）
  const baseOutputDir = resolveBaseOutputDir();
  const outputDir = path.join(baseOutputDir, 'CompareEnglishWord', safeUserEmail, safeVideoName);
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  // ：  task   mp4  ，  wordA-wordB.mp4
  let filename = `${wordA}-${wordB}.mp4`;
  if (task.videoPath && typeof task.videoPath === 'string') {
    const base = path.basename(task.videoPath.split('?')[0]);
    if (base.endsWith('.mp4')) {
      filename = base;
    }
  }

  const outputFile = path.join(outputDir, filename);

  log(`\n------------------------------------------------------------`, 'blue');
  log(localizeScriptLog(`🎯 拾取待渲染任务: [${taskId}] ${task.wordA} vs ${task.wordB}`), 'blue');
  log(localizeScriptLog(`📂 存储目录路径: CompareEnglishWord/${cleanFolder}`), 'blue');
  log(localizeScriptLog(`💾 本地存储位置: ${outputFile}`), 'green');
  if (CURRENT_AUTH_TOKEN) {
    const masked = CURRENT_AUTH_TOKEN.length > 12 ? `${CURRENT_AUTH_TOKEN.slice(0, 6)}...${CURRENT_AUTH_TOKEN.slice(-6)}` : '***';
    log(localizeScriptLog(`🔑 携带用户鉴权凭据: ${masked}`), 'gray');
  } else if (!HAS_R2_CONFIG) {
    log(localizeScriptLog(`⚠️ 提示: 当前未检测到登录 Token，若需服务端代理上传，请先在桌面客户端登录账号`), 'yellow');
  }

  // d. 任务已通过 claimNextTask 在服务端原子锁定为 rendering，此处直接开始渲染流程
  log(localizeScriptLog(`✅ 任务 [${taskId}] 已由服务端原子锁定为「正在渲染」，开始本地渲染...`), 'green');

  // e.  ： 、 、 ，
  log(localizeScriptLog(`📥 正在预下载并校验核心素材 (音频/图片/文字)...`), 'yellow');

  // 1)
  let summaryData = task.summaryData;
  const cdnFolderUrl = `${getCdnDomain()}/CompareEnglishWord/${cleanFolder}`;
  if (!summaryData || !Array.isArray(summaryData.segments) || summaryData.segments.length === 0) {
    const summaryCdnUrl = `${cdnFolderUrl}/summary.json?_t=${Date.now()}`;
    try {
      const sRes = await fetch(summaryCdnUrl, { signal: AbortSignal.timeout(10000) });
      if (sRes.ok) summaryData = await sRes.json();
    } catch (e) {}
  }

  if (!summaryData || !Array.isArray(summaryData.segments) || summaryData.segments.length === 0) {
    throw new Error(localizeScriptLog(`❌ 素材缺失: 未能获取到有效的文字段落数据 (segments 为空)，拦截渲染以保护质量。`));
  }

  // 2)
  const assetsDir = path.join(outputDir, 'assets');
  if (!fs.existsSync(assetsDir)) {
    fs.mkdirSync(assetsDir, { recursive: true });
  }

  const localAudioPath = path.join(assetsDir, 'audio_en.mp3');
  const rawAudioUrl = task.audioPath ? task.audioPath.split('?')[0] : `${cdnFolderUrl}/audio_en.mp3`;
  const audioDownloaded = await downloadFile(rawAudioUrl, localAudioPath, 5000);

  if (!audioDownloaded && !fs.existsSync(localAudioPath)) {
    throw new Error(localizeScriptLog(`❌ 音频素材准备失败: 无法下载或音频文件无效 (${rawAudioUrl})`));
  }

  // ( )
  const physicalAudioDuration = getMediaExactDuration(localAudioPath);

  // segments
  let maxSpeechEndTime = 0;
  for (const seg of summaryData.segments) {
    const end = seg.end_en || seg.end || 0;
    if (end > maxSpeechEndTime) maxSpeechEndTime = end;
    if (Array.isArray(seg.words_en)) {
      for (const w of seg.words_en) {
        if (w.end > maxSpeechEndTime) maxSpeechEndTime = w.end;
      }
    }
  }

  // ：  meta.duration_en，  meta.duration
  let durationSeconds = 18;
  if (typeof summaryData?.meta?.duration_en === 'number' && summaryData.meta.duration_en > 0) {
    durationSeconds = summaryData.meta.duration_en;
  } else if (physicalAudioDuration && physicalAudioDuration > 0) {
    durationSeconds = physicalAudioDuration;
  } else if (maxSpeechEndTime > 0) {
    durationSeconds = maxSpeechEndTime;
  }

  // 3) 准备 01 与 02 两张核心图片
  const localImg01Path = path.join(assetsDir, '01.png');
  const localImg02Path = path.join(assetsDir, '02.png');
  const rawImg01Url = task.img01Path ? task.img01Path.split('?')[0] : `${cdnFolderUrl}/01.png`;
  const rawImg02Url = task.img02Path ? task.img02Path.split('?')[0] : `${cdnFolderUrl}/02.png`;

  let [img1Ok, img2Ok] = await Promise.all([
    downloadFile(rawImg01Url, localImg01Path, 3000),
    downloadFile(rawImg02Url, localImg02Path, 3000),
  ]);

  // 若当前目录未获取到完整的 01.png 或 02.png，自动溯源查找原共享者专辑目录获取图片
  if (!img1Ok || !img2Ok) {
    log(localizeScriptLog(`🔍 检测到当前目录缺少图片素材，正在检查是否为共享视频并自动溯源查找原专辑图片...`), 'yellow');

    let sourceImg01Url = task.sourceImg01Path || summaryData?.sourceImg01Path || '';
    let sourceImg02Url = task.sourceImg02Path || summaryData?.sourceImg02Path || '';
    let sourceFolderPath = task.sourceFolderPath || summaryData?.sourceFolderPath || '';
    let sourceUserEmail = task.sourceUserEmail || summaryData?.sourceUserEmail || '';

    if (sourceFolderPath && (!sourceImg01Url || !sourceImg02Url)) {
      const cleanSrcFolder = sourceFolderPath.replace(/^CompareEnglishWord\//, '').replace(/^\/+|\/+$/g, '');
      if (!sourceImg01Url) sourceImg01Url = `${getCdnDomain()}/CompareEnglishWord/${cleanSrcFolder}/01.png`;
      if (!sourceImg02Url) sourceImg02Url = `${getCdnDomain()}/CompareEnglishWord/${cleanSrcFolder}/02.png`;
    }

    if (!sourceImg01Url || !sourceImg02Url) {
      try {
        const traceRes = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/video/compare-english-word/tasks`, {
          method: 'POST',
          headers: buildWorkerRequestHeaders({ 'Content-Type': 'application/json' }, CURRENT_AUTH_TOKEN, options.scope || activeClientScope),
          body: JSON.stringify({
            action: 'get_share_source_media',
            taskId: taskId,
            videoId: task.videoId,
            folderId: task.folderId,
            folderPath: task.folderPath,
            wordA: task.wordA,
            wordB: task.wordB,
          }),
        });
        if (traceRes.ok) {
          const traceData = await traceRes.json();
          if (traceData && traceData.success) {
            sourceImg01Url = traceData.sourceImg01Url || sourceImg01Url;
            sourceImg02Url = traceData.sourceImg02Url || sourceImg02Url;
            sourceFolderPath = traceData.sourceFolderPath || sourceFolderPath;
            sourceUserEmail = traceData.sourceUserEmail || sourceUserEmail;
          }
        }
      } catch (err: any) {
        log(localizeScriptLog(`溯源共享来源专辑接口请求异常: ${err.message}`), 'yellow');
      }
    }

    if (sourceImg01Url && sourceImg02Url) {
      log(localizeScriptLog(`📂 成功定位到共享来源专辑: 用户 [${sourceUserEmail || '未知'}], 路径 [${sourceFolderPath || '源目录'}]`), 'blue');
      log(localizeScriptLog(`📥 正在从原共享专辑路径下载 01.png 与 02.png...`), 'yellow');
      const [srcImg1Ok, srcImg2Ok] = await Promise.all([
        downloadFile(sourceImg01Url.split('?')[0], localImg01Path, 3000),
        downloadFile(sourceImg02Url.split('?')[0], localImg02Path, 3000),
      ]);
      if (srcImg1Ok && srcImg2Ok) {
        img1Ok = true;
        img2Ok = true;
        log(localizeScriptLog(`✅ 溯源下载成功！已自动获取原共享专辑的 01.png 与 02.png 图片素材。`), 'green');
      }
    }
  }

  if (!img1Ok || !img2Ok) {
    throw new Error(localizeScriptLog(`❌ 图片素材准备失败: 01.png 或 02.png 无法下载或损坏，拦截渲染。`));
  }

  const style = summaryData?.meta?.style || task.style || 'style01';

  // Base64  ， 、  CDN   CORS
  let img01Data = rawImg01Url;
  let img02Data = rawImg02Url;
  try {
    if (fs.existsSync(localImg01Path)) {
      img01Data = `data:image/png;base64,${fs.readFileSync(localImg01Path).toString('base64')}`;
    }
    if (fs.existsSync(localImg02Path)) {
      img02Data = `data:image/png;base64,${fs.readFileSync(localImg02Path).toString('base64')}`;
    }
  } catch (err: any) {
    log(localizeScriptLog(`⚠️ 本地图片转 Base64 失败，降级使用远程 URL: ${err.message}`), 'yellow');
  }

  // Helper function note
  const baseRenderProps = {
    folder: cleanFolder,
    summaryData,
    img01: img01Data,
    img02: img02Data,
    audioEn: rawAudioUrl,
    style,
    durationSeconds,
  };

  log(localizeScriptLog(`✅ 核心素材全部就绪: 采用 meta.duration_en 视频时长 ${durationSeconds.toFixed(2)}s (${Math.ceil(durationSeconds * 30)} 帧)`), 'green');

  // summary.json  ，  14   +
  // audioStartFrom:  （0~15 ， 0~500ms），
  // MP4  ，
  const SUPPORTED_LANG_DEFINITIONS = [
    // 1.   (  +  )
    { lang: 'zh', label: localizeScriptLog('中文字幕'), audioStartFrom: 0, audioVolumeTweak: 0.000, pitchCents: 0 },
    { lang: 'en', label: localizeScriptLog('纯英文'),   audioStartFrom: 1, audioVolumeTweak: 0.002, pitchCents: 2 },
    { lang: 'ja', label: localizeScriptLog('日文字幕'), audioStartFrom: 2, audioVolumeTweak: 0.004, pitchCents: -2 },
    { lang: 'ko', label: localizeScriptLog('韩文字幕'), audioStartFrom: 3, audioVolumeTweak: -0.002, pitchCents: 4 },
    { lang: 'vi', label: localizeScriptLog('越南文字幕'), audioStartFrom: 4, audioVolumeTweak: -0.004, pitchCents: -4 },
    { lang: 'th', label: localizeScriptLog('泰文字幕'), audioStartFrom: 5, audioVolumeTweak: 0.006, pitchCents: 6 },
    { lang: 'id', label: localizeScriptLog('印尼文字幕'), audioStartFrom: 6, audioVolumeTweak: 0.008, pitchCents: 8 },
    // 2.   /   (  CPM +  )
    { lang: 'es', label: localizeScriptLog('西班牙文字幕'), audioStartFrom: 7, audioVolumeTweak: -0.006, pitchCents: -6 },
    { lang: 'fr', label: localizeScriptLog('法文字幕'), audioStartFrom: 8, audioVolumeTweak: 0.003, pitchCents: 3 },
    { lang: 'pt', label: localizeScriptLog('葡萄牙文字幕'), audioStartFrom: 9, audioVolumeTweak: -0.003, pitchCents: -3 },
    { lang: 'de', label: localizeScriptLog('德文字幕'), audioStartFrom: 10, audioVolumeTweak: -0.005, pitchCents: -5 },
    { lang: 'it', label: localizeScriptLog('意大利文字幕'), audioStartFrom: 11, audioVolumeTweak: -0.007, pitchCents: -7 },
    // 3.
    { lang: 'ru', label: localizeScriptLog('俄文字幕'), audioStartFrom: 12, audioVolumeTweak: 0.005, pitchCents: 5 },
    { lang: 'tr', label: localizeScriptLog('土耳其文字幕'), audioStartFrom: 13, audioVolumeTweak: 0.007, pitchCents: 7 },
    // Helper function note

  ];

  // /
  const chosenLang = (
    options.lang ||
    task.targetLang ||
    task.subtitle_language ||
    summaryData?.meta?.subtitle_language ||
    summaryData?.meta?.target_languages?.[0] ||
    summaryData?.subtitle_language ||
    summaryData?.target_languages?.[0] ||
    ''
  ).trim().toLowerCase();
  let renderLangs: typeof SUPPORTED_LANG_DEFINITIONS = [];

  if (chosenLang) {
    const matched = SUPPORTED_LANG_DEFINITIONS.find((item) => item.lang === chosenLang);
    if (matched) {
      renderLangs = [matched];
    }
  }

  // ，  JSON
  if (renderLangs.length === 0) {
    for (const item of SUPPORTED_LANG_DEFINITIONS) {
      if (item.lang === 'en') {
        renderLangs.push(item);
      } else {
        const hasContent = summaryData.segments?.some(
          (seg: any) => typeof seg[`text_${item.lang}`] === 'string' && seg[`text_${item.lang}`].trim().length > 0
        );
        if (hasContent) {
          renderLangs.push(item);
        }
      }
    }
  }

  // Helper function note
  if (renderLangs.length === 0) {
    renderLangs = SUPPORTED_LANG_DEFINITIONS;
  }

  log(localizeScriptLog(`\n🎬 根据任务语言设定检测到 ${renderLangs.length} 种渲染版本，即将开始渲染:`), 'blue');
  renderLangs.forEach((l, idx) => {
    log(`   ${idx + 1}. [${l.lang}] ${l.label} (${wordA}-${wordB}_${l.lang}.mp4)`, 'blue');
  });

  // f.
  const totalStartTime = Date.now();
  const renderedVideos: Array<{
    lang: string;
    label: string;
    outputFile: string;
    filename: string;
    r2Key: string;
    cdnUrl: string;
    size: number;
  }> = [];

  for (let idx = 0; idx < renderLangs.length; idx++) {
    const { lang, label } = renderLangs[idx];
    const langFilename = `${wordA}-${wordB}_${lang}.mp4`;
    const langOutputFile = path.join(outputDir, langFilename);

    log(`\n------------------------------------------------------------`, 'blue');
    log(localizeScriptLog(`▶️ [${idx + 1}/${renderLangs.length}] 正在执行【${label}】渲染 (${langFilename})...`), 'yellow');

    const langRenderProps = {
      ...baseRenderProps,
      lang,
      // ： ，
      audioStartFrom: renderLangs[idx].audioStartFrom ?? idx,
      // ： （ ），
      audioVolumeTweak: renderLangs[idx].audioVolumeTweak ?? 0,
    };

    const langStartTime = Date.now();
    await renderVideoWithRemotion(langOutputFile, langRenderProps, options.concurrency);

    if (!fs.existsSync(langOutputFile)) {
      throw new Error(localizeScriptLog(`❌ 【${label}】渲染流程完成但未在本地找到目标 MP4 文件: ${langOutputFile}`));
    }

    const stats = fs.statSync(langOutputFile);
    const costSec = ((Date.now() - langStartTime) / 1000).toFixed(1);
    const sizeMb = (stats.size / 1024 / 1024).toFixed(2);
    log(localizeScriptLog(`✅ 【${label}】渲染完成! 耗时: ${costSec}s | 文件大小: ${sizeMb} MB`), 'green');

    // ✨  ，  pitch shift，  YouTube
    const pitchCents = renderLangs[idx].pitchCents ?? 0;
    if (pitchCents !== 0) {
      log(localizeScriptLog(`🎵 【${label}】正在对音频轨做微小变调 (${pitchCents > 0 ? '+' : ''}${pitchCents} 音分)，人耳无感知但声学指纹差异化...`), 'yellow');
      const pitchOk = await applyAudioPitchShift(langOutputFile, pitchCents);
      if (pitchOk) {
        log(localizeScriptLog(`✅ 【${label}】音频变调处理完成 (${pitchCents > 0 ? '+' : ''}${pitchCents} 音分)`), 'green');
      } else {
        log(localizeScriptLog(`⚠️ 【${label}】音频变调处理失败，将使用未变调版本继续上传`), 'yellow');
      }
    }

    const r2Key = `CompareEnglishWord/${cleanFolder}/${langFilename}`;
    const cdnUrl = `${getCdnDomain()}/${r2Key}`;

    renderedVideos.push({
      lang,
      label,
      outputFile: langOutputFile,
      filename: langFilename,
      r2Key,
      cdnUrl,
      size: stats.size,
    });
  }

  const totalCostSec = ((Date.now() - totalStartTime) / 1000).toFixed(1);
  log(localizeScriptLog(`\n🎉 全部 ${renderedVideos.length} 个语言版本视频渲染完成! 总渲染耗时: ${totalCostSec}s`), 'green');

  // 精准锁定全局主视频（优先级：指定语言 > 中文 > 英文 > 首个完成的视频）
  const primaryVideo =
    renderedVideos.find((v) => v.lang === chosenLang) ||
    renderedVideos.find((v) => v.lang === 'zh') ||
    renderedVideos.find((v) => v.lang === 'en') ||
    renderedVideos[0];

  // 兼容机制：将选定的全局主视频精准固化一份为默认无语言后缀的根主视频 (wordA-wordB.mp4)
  if (primaryVideo?.outputFile && fs.existsSync(primaryVideo.outputFile)) {
    const defaultCompatFile = path.join(outputDir, `${wordA}-${wordB}.mp4`);
    try {
      fs.copyFileSync(primaryVideo.outputFile, defaultCompatFile);
    } catch (_) { }
  }

  // g.   MP4
  // 1.   --skip-upload，
  if (options.skipUpload) {
    log(localizeScriptLog(`ℹ️ 已启用 --skip-upload 选项，全部视频仅保存在本地。`), 'yellow');
    await updateTaskStatus(
      baseUrl,
      taskId,
      'video_finished',
      `local://${primaryVideo.outputFile}`,
      task.folderPath,
      primaryVideo.size,
      undefined,
      CURRENT_AUTH_TOKEN,
      'compare-english-word'
    );
    return;
  }

  // 2.  ：
  // -   R2   (  Electron  )， 【 】
  // -   R2  ， 【 】
  const useServerProxy = !HAS_R2_CONFIG;
  if (useServerProxy) {
    log(localizeScriptLog(`\n🌐 正在通过【服务端安全代理上传通道】同步 ${renderedVideos.length} 个多语言视频...`), 'yellow');
  } else {
    log(localizeScriptLog(`\n☁️ 检测到本地开发 R2 密钥配置，正在通过【本地直传通道】上传 ${renderedVideos.length} 个多语言视频至 Cloudflare R2...`), 'yellow');
  }

    for (let i = 0; i < renderedVideos.length; i++) {
      const item = renderedVideos[i];
      const isLast = i === renderedVideos.length - 1;
      const sizeMb = (item.size / 1024 / 1024).toFixed(2);

      if (useServerProxy) {
        log(localizeScriptLog(`📤 服务端代理上传【${item.label}】: ${item.filename} (${sizeMb} MB)...`), 'yellow');
        const uploadStart = Date.now();
        const proxyRes = await uploadVideoViaServerProxy(
          baseUrl,
          taskId,
          item.lang,
          item.outputFile,
          item.filename,
          task.folderPath,
          CURRENT_AUTH_TOKEN,
          isLast,
          'compare-english-word'
        );
        if (proxyRes.cdnUrl) {
          item.cdnUrl = proxyRes.cdnUrl;
        }
        const costSec = ((Date.now() - uploadStart) / 1000).toFixed(1);
        log(localizeScriptLog(`✅ 【${item.label}】代理上传成功! 耗时: ${costSec}s | 地址: ${item.cdnUrl}`), 'green');
      } else {
        log(localizeScriptLog(`📤 本地直传上传【${item.label}】: ${item.r2Key}...`), 'yellow');
        const fileBuffer = fs.readFileSync(item.outputFile);

        await retryOperation(
          async () => {
            const res = await uploadToR2(item.r2Key, fileBuffer, 'video/mp4');
            if (!res.success) {
              throw new Error(res.error || localizeScriptLog('R2 上传接口返回失败'));
            }
            return res;
          },
          3,
          2500,
          localizeScriptLog(`R2 视频上传 (${item.lang})`)
        );

        log(localizeScriptLog(`✅ 【${item.label}】本地直传成功: ${item.cdnUrl}`), 'green');

        // 兼容机制：向 R2 上传选定的主视频作为默认根文件，确保旧链接与根链接 100% 访问可用
        if (item.lang === primaryVideo.lang) {
          const defaultCompatKey = `CompareEnglishWord/${cleanFolder}/${wordA}-${wordB}.mp4`;
          await uploadToR2(defaultCompatKey, fileBuffer, 'video/mp4').catch(() => null);
        }
      }
    }

    // Helper function note
    log(localizeScriptLog(`📝 正在向服务端同步状态为「渲染完成 (video_finished)」...`), 'yellow');
    const videosMap: Record<string, string> = {};
    renderedVideos.forEach((v) => {
      videosMap[v.lang] = v.cdnUrl;
    });

    const updateSuccess = await updateTaskStatus(
      baseUrl,
      taskId,
      'video_finished',
      primaryVideo.cdnUrl,
      task.folderPath,
      primaryVideo.size,
      videosMap,
      CURRENT_AUTH_TOKEN,
      'compare-english-word'
    );

    if (updateSuccess) {
      log(localizeScriptLog(`🏆 任务 [${taskId}] ${renderedVideos.length} 个多语言视频全部处理并发布完成!\n`), 'green');
    } else {
      throw new Error(localizeScriptLog(`⚠️ 任务 [${taskId}] 视频已上传成功，但状态回写遇到网络波动，请人工核查`));
    }
}

// ── 5. 渲染任务队列与同类错误熔断机制 ──────────────────────────────────────
let isProcessingQueue = false;
let currentRunningTaskId: string | number | null = null;
const pendingQueue: any[] = [];

// 同类错误连续触发熔断保护 (防止无限重试死循环)
let consecutiveSameErrorCount = 0;
let lastErrorCategory: string | null = null;
const MAX_CONSECUTIVE_SAME_ERROR = 3;
let isCircuitBreakerTripped = false;
const activeSseControllers = new Set<AbortController>();
let pollSleepWakeup: (() => void) | null = null;

function triggerCircuitBreakerAbort() {
  for (const ctrl of Array.from(activeSseControllers)) {
    try {
      ctrl.abort();
    } catch (_) {}
  }
  activeSseControllers.clear();
  if (pollSleepWakeup) {
    const wake = pollSleepWakeup;
    pollSleepWakeup = null;
    wake();
  }
}

function interruptibleSleep(ms: number): Promise<void> {
  if (isCircuitBreakerTripped) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pollSleepWakeup === finish) pollSleepWakeup = null;
      resolve();
    };
    const timer = setTimeout(finish, ms);
    pollSleepWakeup = finish;
  });
}

export function resetErrorCircuitBreaker(resetTripped = false) {
  if (consecutiveSameErrorCount > 0 || lastErrorCategory !== null) {
    consecutiveSameErrorCount = 0;
    lastErrorCategory = null;
  }
  if (resetTripped) {
    isCircuitBreakerTripped = false;
  }
}

export function isWorkerCircuitBreakerTripped(): boolean {
  return isCircuitBreakerTripped;
}

export function extractErrorCategory(err: any): string {
  if (!err) return 'UnknownError';
  const fullText = [
    err.message,
    err.errorSnippet,
    err.details,
    err.stderr,
    err.stdout,
    String(err),
  ].filter(Boolean).join(' ');

  // 0. HTTP 致命客户端/权限/任务缺失错误 (优先归类，禁止静默掩盖 4xx)
  const explicitCode = Number(err?.statusCode);
  if ([400, 401, 403, 404, 405].includes(explicitCode)) {
    return `HttpFatalError (${explicitCode})`;
  }
  const httpMatch = fullText.match(/\bHTTP\s+(400|401|403|404|405)\b/i);
  if (httpMatch) {
    return `HttpFatalError (${httpMatch[1]})`;
  }

  // 1. 网络连接 / 超时 / 代理上传异常 (优先于普通 TypeError 匹配，防止 TypeError: fetch failed 被误判为代码逻辑错误)
  if (
    /ECONNREFUSED|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENOTFOUND|socket hang up|fetch failed|timed out|Network error|TimeoutError/i.test(fullText)
  ) {
    return 'NetworkConnectionError';
  }
  // 2. Remotion 单调递增区间校验失败 (inputRange must be strictly monotonically increasing)
  if (fullText.includes('inputRange must be strictly monotonically increasing')) {
    return 'RemotionMonotonicInputRangeError';
  }
  // 3. ReferenceError: xxx is not defined
  if (fullText.includes('ReferenceError')) {
    const match = fullText.match(/ReferenceError:\s*(\w+)/);
    return match ? `ReferenceError (${match[1]})` : 'ReferenceError';
  }
  // 4. TypeError
  if (fullText.includes('TypeError')) {
    const match = fullText.match(/TypeError:\s*([^:\n\r]+)/);
    return match ? `TypeError (${match[1].trim().slice(0, 30)})` : 'TypeError';
  }
  // 5. SyntaxError
  if (fullText.includes('SyntaxError')) {
    return 'SyntaxError';
  }
  // 6. 内存溢出 / OOM
  if (err.isOom || /Out of memory|malloc.*failed|ERR_INSUFFICIENT_RESOURCES/i.test(fullText)) {
    return 'OutOfMemoryError';
  }
  // 7. Remotion 进程崩溃退出
  if (fullText.includes('Remotion 渲染进程异常退出') || fullText.includes('Remotion render process exited unexpectedly')) {
    const match = fullText.match(/状态码[:：]\s*(\d+)|status code:\s*(\d+)/i);
    const code = match ? (match[1] || match[2]) : (err.exitCode != null ? String(err.exitCode) : 'unknown');
    return `RemotionProcessExit (code ${code})`;
  }
  // 8. 磁盘满
  if (fullText.includes('ENOSPC')) {
    return 'DiskFullError';
  }
  // 9. 匹配通用标准 Error 名称
  const errMatch = fullText.match(/^([A-Za-z]+Error):/);
  if (errMatch) return errMatch[1];

  const firstLine = String(err.message || fullText).split(/[\r\n]/)[0].trim();
  return firstLine.slice(0, 50) || 'UnknownError';
}

export async function handleTaskErrorWithCircuitBreaker(task: any, baseUrl: string, err: any) {
  const currentCategory = extractErrorCategory(err);
  if (lastErrorCategory && currentCategory === lastErrorCategory) {
    consecutiveSameErrorCount++;
  } else {
    lastErrorCategory = currentCategory;
    consecutiveSameErrorCount = 1;
  }

  const taskLabel = currentRunningTaskId ?? task?.videoId ?? task?.id ?? 'unknown';
  const skipRestoreOnFatalStatus =
    currentCategory === 'HttpFatalError (404)' ||
    currentCategory === 'HttpFatalError (401)' ||
    currentCategory === 'HttpFatalError (403)';
  let restored = false;
  if (taskLabel && taskLabel !== 'unknown' && !skipRestoreOnFatalStatus) {
    const mod: VideoModule = task?.__module
      ? inferModuleFromHints(task.__module, task?.folderPath, taskLabel)
      : detectTaskModule(task);
    restored = await updateTaskStatus(
      baseUrl,
      taskLabel,
      'waiting_render',
      undefined,
      task?.folderPath,
      undefined,
      undefined,
      CURRENT_AUTH_TOKEN,
      mod
    ).catch(() => false);
  }

  if (restored) {
    log(localizeScriptLog(`❌ 任务 [${taskLabel}] 执行异常: ${err.message}，已自动恢复为待渲染状态`), 'red');
  } else if (skipRestoreOnFatalStatus) {
    log(localizeScriptLog(`❌ 任务 [${taskLabel}] 执行异常: ${err.message}（致命状态 ${currentCategory}，跳过待渲染状态回写）`), 'red');
  } else {
    log(localizeScriptLog(`❌ 任务 [${taskLabel}] 执行异常: ${err.message}（尝试恢复待渲染状态失败，请核查服务端状态）`), 'red');
  }

  if (consecutiveSameErrorCount > 1 && consecutiveSameErrorCount < MAX_CONSECUTIVE_SAME_ERROR) {
    log(localizeScriptLog(`⚠️ 同类型错误 [${currentCategory}] 连续出现 (${consecutiveSameErrorCount}/${MAX_CONSECUTIVE_SAME_ERROR}) 次`), 'yellow');
  }

  if (consecutiveSameErrorCount >= MAX_CONSECUTIVE_SAME_ERROR) {
    if (currentCategory === 'NetworkConnectionError') {
      // 网络连接/代理上传异常属于瞬态网络抖动，不杀死整个渲染进程，而是进行网络恢复冷却后重置计数器
      log(localizeScriptLog(`\n⚠️ 检测到网络连接/代理上传异常已发生 ${consecutiveSameErrorCount} 次，正在进入 10 秒网络恢复冷却等待，稍后继续任务轮询...`), 'yellow');
      await interruptibleSleep(10000);
      consecutiveSameErrorCount = 0;
      return;
    }

    isCircuitBreakerTripped = true;
    log(localizeScriptLog(`\n🛑 [熔断机制触发] 同类型错误 [${currentCategory}] 已连续出现 3 次，为防止系统无限死循环重试，立即停止执行后续渲染操作！`), 'red');
    pendingQueue.length = 0;
    triggerCircuitBreakerAbort();
  }
}

async function enqueueRenderTask(
  task: any,
  baseUrl: string,
  options: RenderWorkerOptions = {}
) {
  if (isCircuitBreakerTripped) {
    return;
  }
  const taskId = task.videoId || task.id;
  // ，
  if (currentRunningTaskId != null && currentRunningTaskId === taskId) {
    return;
  }
  // Helper function note
  const exists = pendingQueue.some((t) => (t.videoId || t.id) === taskId);
  if (exists) return;

  pendingQueue.push(task);
  triggerQueue(baseUrl, options);
}

async function triggerQueue(
  baseUrl: string,
  options: RenderWorkerOptions = {}
) {
  if (isProcessingQueue || isCircuitBreakerTripped) return;
  isProcessingQueue = true;

  try {
    while (!isCircuitBreakerTripped) {
      let task = pendingQueue.shift();
      if (!task) {
        // 尝试即刻连贯抢占下一个任务，实现批量任务流水线无缝渲染，免除空档等待
        const clientScope = options.scope || activeClientScope;
        let nextTask: any = null;
        try {
          nextTask = await claimNextTaskAnyModule(baseUrl, CURRENT_AUTH_TOKEN, clientScope);
        } catch (claimErr: any) {
          log(localizeScriptLog(`流水线接续抢单跳过 (${claimErr?.message || '请求异常'})`), 'yellow');
          break;
        }
        if (nextTask) {
          const modName = nextTask.__module === 'ap-calculus-frq' ? '[微积分 FRQ]' : nextTask.__module === 'ap-calculus-mcq' ? '[微积分 MCQ]' : '[对比学单词]';
          const taskDesc = nextTask.__module === 'ap-calculus-frq' || nextTask.__module === 'ap-calculus-mcq'
            ? `${nextTask.title || nextTask.folderPath || nextTask.id}`
            : `${nextTask.wordA} vs ${nextTask.wordB}`;
          log(localizeScriptLog(`\n⚡ [流水线接续抢单] 成功锁定待渲染任务: ${modName} [${nextTask.videoId || nextTask.id}] ${taskDesc}`), 'green');
          task = nextTask;
        } else {
          break;
        }
      }

      currentRunningTaskId = task.videoId || task.id;
      try {
        await processSingleTask(task, baseUrl, options);
        // 成功完成任务，重置同类错误熔断器
        resetErrorCircuitBreaker();
      } catch (err: any) {
        await handleTaskErrorWithCircuitBreaker(task, baseUrl, err);
        if (isCircuitBreakerTripped) {
          break;
        }
        // 异常冷静防抖缓冲：可中断休眠 3 秒，避免极速死循环抢单消耗系统与数据库资源
        await interruptibleSleep(3000);
      } finally {
        currentRunningTaskId = null;
      }
    }
  } finally {
    isProcessingQueue = false;
    currentRunningTaskId = null;
  }
}

// ── 6. SSE 任务实时下发监听 (全模块多路长连接) ────────────────────────────────
async function listenSSEForModule(
  baseUrl: string,
  module: VideoModule,
  options: RenderWorkerOptions = {}
) {
  const eventsUrl = `${baseUrl.replace(/\/+$/, '')}/api/video/${module}/events/`;
  const modLabel = module === 'ap-calculus-frq' ? '微积分 FRQ' : module === 'ap-calculus-mcq' ? '微积分 MCQ' : '对比学单词';

  let consecutiveAuthFailures = 0;
  let consecutiveClientFailures = 0;
  let consecutiveGeneralFailures = 0;
  const MAX_SSE_AUTH_FAILURES = 3;
  const MAX_SSE_CLIENT_FAILURES = 3;
  const MAX_SSE_GENERAL_FAILURES = 10;

  while (true) {
    if (isCircuitBreakerTripped) return;
    const sseAbortController = new AbortController();
    activeSseControllers.add(sseAbortController);
    const connectStartedAt = Date.now();
    let retryDelayMs = 10000;
    try {
      log(localizeScriptLog(`📡 正在建立 [${modLabel}] SSE 实时任务下发长连接: ${eventsUrl}...`), 'blue');
      const clientScope = options.scope || activeClientScope;
      const headers = buildWorkerRequestHeaders(
        {
          'Accept': 'text/event-stream',
          'Cache-Control': 'no-cache',
        },
        CURRENT_AUTH_TOKEN,
        clientScope
      );
      const res = await fetch(eventsUrl, { headers, signal: sseAbortController.signal });

      if (res.status === 401 || res.status === 403) {
        consecutiveAuthFailures++;
        if (consecutiveAuthFailures >= MAX_SSE_AUTH_FAILURES) {
          isCircuitBreakerTripped = true;
          log(localizeScriptLog(`🛑 [${modLabel}] SSE 连续 ${consecutiveAuthFailures} 次鉴权失败 (HTTP ${res.status})，Token 已失效，自动熔断停止重连！`), 'red');
          triggerCircuitBreakerAbort();
          return;
        }
        const backoffMs = Math.min(300000, 15000 * Math.pow(2, consecutiveAuthFailures - 1));
        log(localizeScriptLog(`⚠️ [${modLabel}] SSE 鉴权失败 (HTTP ${res.status}，第 ${consecutiveAuthFailures}/${MAX_SSE_AUTH_FAILURES} 次)，${Math.round(backoffMs / 1000)} 秒后重试...`), 'yellow');
        await interruptibleSleep(backoffMs);
        continue;
      }

      if (res.status === 400 || res.status === 404 || res.status === 405 || res.status === 410 || res.status === 422) {
        consecutiveClientFailures++;
        if (consecutiveClientFailures >= MAX_SSE_CLIENT_FAILURES) {
          log(localizeScriptLog(`🛑 [${modLabel}] SSE 接口连续 ${consecutiveClientFailures} 次返回 HTTP ${res.status}，已停止该通道 SSE 重连（避免无效请求浪费）`), 'red');
          return;
        }
        const clientBackoffMs = consecutiveClientFailures === 1 ? 15000 : 60000;
        log(localizeScriptLog(`⚠️ [${modLabel}] SSE 接口异常 (HTTP ${res.status}，第 ${consecutiveClientFailures}/${MAX_SSE_CLIENT_FAILURES} 次)，${Math.round(clientBackoffMs / 1000)} 秒后重试...`), 'yellow');
        await interruptibleSleep(clientBackoffMs);
        continue;
      }

      if (!res.ok || !res.body) {
        const err: any = new Error(localizeScriptLog(`无法建立 SSE 连接 (HTTP ${res.status})`));
        err.status = res.status;
        const retryAfterMs = parseRetryAfterMs(res);
        if (retryAfterMs) err.retryAfterMs = retryAfterMs;
        throw err;
      }

      const contentType = (res.headers?.get?.('content-type') || '').toLowerCase();
      if (contentType && !contentType.includes('text/event-stream')) {
        try { await res.body.cancel(); } catch {}
        throw new Error(localizeScriptLog(`SSE 响应类型异常 (${contentType})`));
      }

      consecutiveAuthFailures = 0;
      consecutiveClientFailures = 0;

      log(localizeScriptLog(`⚡ [${modLabel}] SSE 任务长连接已打通！已进入「即时事件下发」监听状态。`), 'green');

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let receivedUsefulEvent = false;

      while (true) {
        if (isCircuitBreakerTripped) {
          try { await reader.cancel(); } catch (_) {}
          return;
        }
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > 262144) {
          buffer = buffer.slice(-65536);
        }
        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() || '';

        for (const block of parts) {
          const trimmed = block.trim();
          if (!trimmed || trimmed.startsWith(':')) continue;

          let eventName = 'message';
          let dataStr = '';

          for (const line of trimmed.split(/\r?\n/)) {
            if (line.startsWith('event:')) {
              eventName = line.replace('event:', '').trim();
            } else if (line.startsWith('data:')) {
              dataStr = line.replace('data:', '').trim();
            }
          }

          if (eventName === 'new_task' && dataStr) {
            receivedUsefulEvent = true;
            consecutiveGeneralFailures = 0;
            if (isCircuitBreakerTripped) {
              try { await reader.cancel(); } catch (_) {}
              return;
            }
            if (isProcessingQueue || pendingQueue.length > 0 || currentRunningTaskId != null) {
              log(localizeScriptLog(`\n🔔 [${modLabel} SSE 通知] 当前正在渲染任务 [${currentRunningTaskId ?? 'queue'}]，跳过多余预抢占（完成后将自动无缝接续）`), 'gray');
              continue;
            }
            try {
              const claimedTask = await claimNextTask(baseUrl, CURRENT_AUTH_TOKEN, clientScope, module);
              if (claimedTask) {
                const taskDesc = module === 'ap-calculus-frq' || module === 'ap-calculus-mcq'
                  ? `${claimedTask.title || claimedTask.folderPath || claimedTask.id}`
                  : `${claimedTask.wordA} vs ${claimedTask.wordB}`;
                log(localizeScriptLog(`\n🔔 [${modLabel} SSE 抢单成功] 成功锁定待渲染任务: [${claimedTask.videoId || claimedTask.id}] ${taskDesc}`), 'green');
                enqueueRenderTask(claimedTask, baseUrl, options);
              } else {
                log(localizeScriptLog(`\n🔔 [${modLabel} SSE 消息触发] 任务已被其他 Worker 提前锁定或非当前用户任务，跳过`), 'gray');
              }
            } catch (err: any) {
              log(localizeScriptLog(`解析或抢占 [${modLabel}] SSE 任务异常: ${err.message}`), 'red');
            }
          } else if (eventName === 'ready') {
            receivedUsefulEvent = true;
            consecutiveGeneralFailures = 0;
            log(localizeScriptLog(`📡 服务端确认 [${modLabel}] 长连接就绪 (SSE Ready)`), 'gray');
          }
        }
      }

      // 若连接存活超过 30 秒或收到过有效事件，视为正常断开并重置退避；否则按异常闪断做指数退避
      const aliveMs = Date.now() - connectStartedAt;
      if (aliveMs > 30000 || receivedUsefulEvent) {
        consecutiveGeneralFailures = 0;
        retryDelayMs = 5000 + Math.floor(Math.random() * 2000);
      } else {
        consecutiveGeneralFailures++;
        if (consecutiveGeneralFailures >= MAX_SSE_GENERAL_FAILURES) {
          log(localizeScriptLog(`🛑 [${modLabel}] SSE 连续 ${consecutiveGeneralFailures} 次异常闪断，已暂停该通道 SSE 重连`), 'red');
          return;
        }
        const jitter = Math.floor(Math.random() * 3000);
        retryDelayMs = Math.min(300000, 10000 * Math.pow(2, consecutiveGeneralFailures - 1)) + jitter;
        log(localizeScriptLog(`[${modLabel}] SSE 连接短时断开 (${aliveMs}ms)，${Math.round(retryDelayMs / 1000)} 秒后退避重连...`), 'yellow');
      }
    } catch (err: any) {
      if (isCircuitBreakerTripped || sseAbortController.signal.aborted) {
        return;
      }
      consecutiveGeneralFailures++;
      if (consecutiveGeneralFailures >= MAX_SSE_GENERAL_FAILURES) {
        log(localizeScriptLog(`🛑 [${modLabel}] SSE 连续 ${consecutiveGeneralFailures} 次重连失败 (${err.message})，已停止该通道 SSE 重连`), 'red');
        return;
      }
      const jitter = Math.floor(Math.random() * 3000);
      retryDelayMs = err?.retryAfterMs
        ? err.retryAfterMs + jitter
        : Math.min(300000, 10000 * Math.pow(2, consecutiveGeneralFailures - 1)) + jitter;
      log(localizeScriptLog(`[${modLabel}] SSE 长连接中断: ${err.message}，${Math.round(retryDelayMs / 1000)} 秒后退避重连 (${consecutiveGeneralFailures}/${MAX_SSE_GENERAL_FAILURES})...`), 'yellow');
    } finally {
      activeSseControllers.delete(sseAbortController);
    }

    if (isCircuitBreakerTripped) return;
    await interruptibleSleep(retryDelayMs);
  }
}

async function startSSEListener(
  baseUrl: string,
  options: RenderWorkerOptions = {}
) {
  // 同时监听 CompareEnglishWord 与 ApCalculusMCQ/FRQ 频道的任务下发
  listenSSEForModule(baseUrl, 'compare-english-word', options).catch((err) => {
    log(localizeScriptLog(`[对比学单词] SSE 线程异常: ${err.message}`), 'red');
  });
  listenSSEForModule(baseUrl, 'ap-calculus-mcq', options).catch((err) => {
    log(localizeScriptLog(`[微积分 MCQ] SSE 线程异常: ${err.message}`), 'red');
  });
  listenSSEForModule(baseUrl, 'ap-calculus-frq', options).catch((err) => {
    log(localizeScriptLog(`[微积分 FRQ] SSE 线程异常: ${err.message}`), 'red');
  });
}

// ── 7. 主启动入口 / 调度循环 ───────────────────────────────────────────
async function main() {
  const args = process.argv.slice(2);
  const isOnce = args.includes('--once');
  const skipUpload = args.includes('--skip-upload');
  const baseUrlArg = args.find((a) => a.startsWith('--url='));
  const baseUrl = (baseUrlArg ? baseUrlArg.replace('--url=', '') : DEFAULT_API_BASE).trim().replace(/\/+$/, '');
  const concurrencyArg = args.find((a) => a.startsWith('--concurrency='));
  const envConcurrency = process.env.REMOTION_CONCURRENCY;
  const isElectronClient = args.includes('--client=electron') || args.some((a) => a.startsWith('--client=electron')) || process.env.SHORTVIDEO_CLIENT_MODE === 'electron';
  const defaultConcurrency = '2';
  const concurrency = concurrencyArg ? concurrencyArg.replace('--concurrency=', '') : (envConcurrency || defaultConcurrency);
  const langArg = args.find((a) => a.startsWith('--lang=') || a.startsWith('--target-lang='));
  const targetLang = langArg ? langArg.split('=')[1]?.trim().toLowerCase() : undefined;
  if (targetLang) {
    process.env.SHORTVIDEO_LANG = targetLang;
  }

  const scopeArg = args.find((a) => a.startsWith('--scope='));
  const clientScope: 'current_user' | 'all_users' = scopeArg
    ? (scopeArg.split('=')[1]?.trim() as 'current_user' | 'all_users')
    : (isElectronClient ? 'current_user' : 'all_users');
  activeClientScope = clientScope;

  const options: RenderWorkerOptions = { skipUpload, concurrency, lang: targetLang, scope: clientScope };

  // 启动即主动预热/固化各个模板模块的 Remotion Bundle，确保独立客户端完全脱离源码也能秒级免打包就绪
  const rebuildBundle = args.includes('--rebuild-bundle') || args.includes('--clean-bundle');
  try {
    await ensureRemotionBundle(rebuildBundle, 'CompareEnglishWord');
    await ensureRemotionBundle(rebuildBundle, 'ApCalculusMCQ');
    await ensureRemotionBundle(rebuildBundle, 'ApCalculusFRQ');
  } catch (_) { }

  const cewCache = getBundleCacheDir('CompareEnglishWord');
  const mcqCache = getBundleCacheDir('ApCalculusMCQ');
  const frqCache = getBundleCacheDir('ApCalculusFRQ');

  console.clear();
  log(`============================================================`, 'green');
  log(localizeScriptLog(`🎬 短视频远程渲染工作进程 (ShortVideo Render Worker)`), 'green');
  log(localizeScriptLog(`💻 本机硬件配置: ${os.cpus()[0]?.model || 'CPU'} (${os.cpus().length} 核心) | 内存: ${(os.totalmem() / 1024 / 1024 / 1024).toFixed(1)} GB`), 'blue');
  log(localizeScriptLog(`⚡ 渲染并发配置: ${concurrency}x`), 'blue');
  if (targetLang) {
    log(localizeScriptLog(`🌍 指定渲染语言: ${targetLang}`), 'blue');
  }
  log(localizeScriptLog(`🎯 任务调度范围: ${clientScope === 'current_user' ? '🔒 仅限当前登录用户 (Electron 客户端模式)' : '🌍 全局任务队列 (支持渲染所有用户的待处理视频 - CLI 模式)'}`), 'blue');
  log(localizeScriptLog(`🌐 目标服务端: ${baseUrl}`), 'blue');
  log(localizeScriptLog(`☁️ 视频上传通道: ${HAS_R2_CONFIG ? '⚡ 本地直传模式 (Local R2)' : '🌐 服务端安全代理模式 (Server R2 Proxy)'}`), 'green');
  log(localizeScriptLog(`🔑 用户会话鉴权: ${CURRENT_AUTH_TOKEN ? '✅ 已绑定当前用户 Token (安全会话)' : '⚠️ 未传入 Token (公共无鉴权模式)'}`), CURRENT_AUTH_TOKEN ? 'green' : 'yellow');
  log(localizeScriptLog(`⚡ Remotion 缓存 (单词对比): ${fs.existsSync(path.join(cewCache, 'index.html')) ? '✅ 已就绪 (秒级免打包)' : '⏳ 首次任务自动固化'} (${cewCache})`), 'blue');
  log(localizeScriptLog(`⚡ Remotion 缓存 (微积分 MCQ): ${fs.existsSync(path.join(mcqCache, 'index.html')) ? '✅ 已就绪 (秒级免打包)' : '⏳ 首次任务自动固化'} (${mcqCache})`), 'blue');
  log(localizeScriptLog(`⚡ Remotion 缓存 (微积分 FRQ): ${fs.existsSync(path.join(frqCache, 'index.html')) ? '✅ 已就绪 (秒级免打包)' : '⏳ 首次任务自动固化'} (${frqCache})`), 'blue');
  log(localizeScriptLog(`🔁 运行模式: ${isOnce ? '单次执行 (--once)' : '后台守护监听'}`), 'blue');
  log(`============================================================\n`, 'green');

  if (!baseUrl) {
    log(localizeScriptLog('❌ 缺少目标服务端地址，请配置 NEXT_PUBLIC_APP_SITE_URL 或通过 --url= 传入'), 'red');
    process.exit(1);
  }

  // 严格安全鉴权校验：
  if (!CURRENT_AUTH_TOKEN && !HAS_R2_CONFIG) {
    log(localizeScriptLog(`❌ [登录拦截] 当前未检测到用户登录凭据 (Token 为空)，已终止执行渲染！`), 'red');
    log(localizeScriptLog(`💡 提示: 请先在 ShortVideo 桌面客户端的主站窗口中登录账号后再开始渲染。\n`), 'yellow');
    process.exit(1);
  }

  // 后台模式下，优先拉起 SSE 任务即时通知长连接
  if (!isOnce) {
    startSSEListener(baseUrl, options).catch((err) => {
      log(localizeScriptLog(`SSE 监听主线程异常: ${err.message}`), 'red');
    });
  }

  // 主轮询循环：补偿 SSE 丢包/重连空档，每隔 POLL_INTERVAL_MS 向服务端原子抢单 (支持空闲智能自适应退避)
  let idlePollCount = 0;
  let consecutivePollAuthErrors = 0;
  let consecutivePollClientErrors = 0;
  let consecutivePollGeneralErrors = 0;
  const MAX_POLL_AUTH_FAILURES = 3;
  const MAX_POLL_CLIENT_FAILURES = 5;
  while (true) {
    if (isCircuitBreakerTripped) {
      log(localizeScriptLog(`🛑 渲染器已触发同类错误 3 次熔断机制并停止，请排查原因修复后重新启动。`), 'red');
      process.exit(1);
    }

    try {
      // 如果当前已有任务正在执行或队列非空，跳过主动轮询，避免超额抢单
      if (!isProcessingQueue && pendingQueue.length === 0 && currentRunningTaskId == null) {
        const claimedTask = await claimNextTaskAnyModule(baseUrl, CURRENT_AUTH_TOKEN, clientScope);
        consecutivePollAuthErrors = 0;
        consecutivePollClientErrors = 0;
        consecutivePollGeneralErrors = 0;
        if (claimedTask) {
          idlePollCount = 0;
          const modName = claimedTask.__module === 'ap-calculus-frq' ? '[微积分 FRQ]' : claimedTask.__module === 'ap-calculus-mcq' ? '[微积分 MCQ]' : '[对比学单词]';
          const taskDesc = claimedTask.__module === 'ap-calculus-frq' || claimedTask.__module === 'ap-calculus-mcq'
            ? `${claimedTask.title || claimedTask.folderPath || claimedTask.id}`
            : `${claimedTask.wordA} vs ${claimedTask.wordB}`;
          log(localizeScriptLog(`\n⚡ [轮询抢单] 成功锁定待渲染任务: ${modName} [${claimedTask.videoId || claimedTask.id}] ${taskDesc}`), 'green');
          enqueueRenderTask(claimedTask, baseUrl, options);
        } else if (!isProcessingQueue && currentRunningTaskId == null) {
          idlePollCount++;
          if (idlePollCount === 1 || idlePollCount % 6 === 0) {
            log(localizeScriptLog(`⏳ 渲染调度服务端连接正常，当前队列中没有待渲染视频任务，静默等待中...`), 'gray');
          }
        }
      }

      if (isOnce) {
        while (isProcessingQueue || pendingQueue.length > 0) {
          if (isCircuitBreakerTripped) {
            log(localizeScriptLog(`🛑 渲染器已触发同类错误 3 次熔断机制并停止，请排查原因修复后重新启动。`), 'red');
            process.exit(1);
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        log(localizeScriptLog(`\n单次运行模式完成，退出。`), 'gray');
        break;
      }

      const adaptiveInterval = Math.min(120000, POLL_INTERVAL_MS + Math.min(idlePollCount, 9) * 10000);
      await interruptibleSleep(adaptiveInterval);
    } catch (e: any) {
      if (isCircuitBreakerTripped) {
        log(localizeScriptLog(`🛑 渲染器已触发同类错误 3 次熔断机制并停止，请排查原因修复后重新启动。`), 'red');
        process.exit(1);
      }
      if (e?.status === 401 || e?.status === 403) {
        consecutivePollAuthErrors++;
        if (consecutivePollAuthErrors >= MAX_POLL_AUTH_FAILURES) {
          isCircuitBreakerTripped = true;
          log(localizeScriptLog(`🛑 轮询抢单连续 ${consecutivePollAuthErrors} 次鉴权失败 (HTTP ${e.status})，Token 已失效，自动停止轮询进程！`), 'red');
          triggerCircuitBreakerAbort();
          process.exit(1);
        }
        const backoffMs = Math.min(300000, 15000 * Math.pow(2, consecutivePollAuthErrors - 1));
        log(localizeScriptLog(`⚠️ 轮询鉴权失败 (HTTP ${e.status}，第 ${consecutivePollAuthErrors}/${MAX_POLL_AUTH_FAILURES} 次)，${Math.round(backoffMs / 1000)} 秒后退避重试...`), 'yellow');
        await interruptibleSleep(backoffMs);
        continue;
      }
      if (e?.status === 400 || e?.status === 404 || e?.status === 405 || e?.status === 410 || e?.status === 422) {
        consecutivePollClientErrors++;
        if (consecutivePollClientErrors >= MAX_POLL_CLIENT_FAILURES) {
          isCircuitBreakerTripped = true;
          log(localizeScriptLog(`🛑 轮询抢单连续 ${consecutivePollClientErrors} 次接口异常 (HTTP ${e.status})，自动停止轮询进程以避免无效请求浪费！`), 'red');
          triggerCircuitBreakerAbort();
          process.exit(1);
        }
        const backoffMs = Math.min(300000, 30000 * Math.pow(2, consecutivePollClientErrors - 1));
        log(localizeScriptLog(`⚠️ 轮询接口异常 (HTTP ${e.status}，第 ${consecutivePollClientErrors}/${MAX_POLL_CLIENT_FAILURES} 次)，${Math.round(backoffMs / 1000)} 秒后退避重试...`), 'yellow');
        await interruptibleSleep(backoffMs);
        continue;
      }
      consecutivePollGeneralErrors++;
      const backoffMs = e?.retryAfterMs
        ? e.retryAfterMs
        : Math.min(300000, POLL_INTERVAL_MS * Math.pow(2, Math.min(consecutivePollGeneralErrors - 1, 4)));
      log(localizeScriptLog(`轮询异常 (${e.message})，${Math.round(backoffMs / 1000)} 秒后退避重试...`), 'red');
      await interruptibleSleep(backoffMs);
    }
  }
}

if (typeof require !== 'undefined' && require.main === module) {
  main().catch((err) => {
    console.error('Fatal Worker Error:', err);
    process.exit(1);
  });
}