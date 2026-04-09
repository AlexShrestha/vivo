/**
 * deliver-telegram.mjs — Send already-downloaded video to Telegram via multipart upload
 */
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { execSync } from 'node:child_process';

const TOKEN = '8746795746:AAEVDlLtUhyDbm0KAWyBiwQ3kbdyjZa0tLM';
const VIDEO_PATH = '/Users/aleksandrshrestha/.openclaw/workspace/jarvis-dashboard/briefing/data/latest-briefing.mp4';
const CAPTION = 'VIVO Daily Briefing — 2026-03-21';

const targets = [
  { id: '968522464', name: "Alex DM" },
  { id: '-5140692522', name: "VIVO Group" },
];

function hasAudioTrack(filePath) {
  try {
    const output = execSync(
      `ffprobe -v quiet -select_streams a:0 -show_entries stream=codec_type -of csv=p=0 "${filePath}"`,
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
    ).trim();
    return output === 'audio';
  } catch (err) {
    console.error(`ffprobe error: ${err.message}`);
    return false;
  }
}

function sendVideo(chatId, videoPath, caption) {
  return new Promise((resolve, reject) => {
    const boundary = '----FormBoundary' + Math.random().toString(36).slice(2);
    const videoData = fs.readFileSync(videoPath);
    const filename = path.basename(videoPath);

    const parts = [];
    // chat_id field
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n`
    ));
    // caption field
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${caption}\r\n`
    ));
    // video file
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="${filename}"\r\nContent-Type: video/mp4\r\n\r\n`
    ));
    parts.push(videoData);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));

    const body = Buffer.concat(parts);

    const options = {
      hostname: 'api.telegram.org',
      path: `/bot${TOKEN}/sendVideo`,
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
      },
      timeout: 60000,
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          resolve(json);
        } catch (e) {
          reject(new Error(`Parse error: ${data.slice(0, 200)}`));
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(body);
    req.end();
  });
}

async function main() {
  if (!fs.existsSync(VIDEO_PATH)) {
    console.error(`Video not found: ${VIDEO_PATH}`);
    process.exit(1);
  }
  const stat = fs.statSync(VIDEO_PATH);
  console.log(`Video: ${(stat.size / 1024 / 1024).toFixed(2)} MB`);

  // Validate audio track
  console.log('Validating audio track...');
  if (!hasAudioTrack(VIDEO_PATH)) {
    console.error('Video has no audio track. Aborting delivery.');
    process.exit(1);
  }
  console.log('Audio track validated.');

  for (const t of targets) {
    console.log(`Sending to ${t.name} (${t.id})...`);
    try {
      const result = await sendVideo(t.id, VIDEO_PATH, CAPTION);
      if (result.ok) {
        console.log(`  OK — delivered to ${t.name}`);
      } else {
        console.error(`  FAILED — ${t.name}: ${result.description || JSON.stringify(result)}`);
      }
    } catch (err) {
      console.error(`  ERROR — ${t.name}: ${err.message}`);
    }
  }
  console.log('Done.');
}

main();
