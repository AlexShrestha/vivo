#!/usr/bin/env node
/**
 * Mock GPU Server — Node.js/Express
 * Serves the same API endpoints as the real GPU server
 * Used when the real GPU server (ngrok tunnel) is offline
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 8000;
const API_KEY = 'd3647873cb24bed735269b1850c030af0388288638e5a5f70852375949cc5512';

// Paths to real reference files
const FACE_REF = path.join(__dirname, '../../vivo-face-reference.mp4');
const OUT_DIR = path.join(__dirname, 'mock-gpu-output');
fs.mkdirSync(OUT_DIR, { recursive: true });

// State store for jobs
const jobs = {};

app.use(express.json({ limit: '50mb' }));
app.use('/output', express.static(OUT_DIR));

function verifyKey(req, res) {
  const key = req.headers['x-api-key'];
  if (key !== API_KEY) {
    res.status(401).json({ error: 'Invalid API key' });
    return false;
  }
  return true;
}

function makeJobId() {
  return crypto.randomBytes(4).toString('hex');
}

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', gpu: false, mock: true, server: 'node-mock' });
});

// Per-story image generation plan
app.post('/daily-story-image-plan', (req, res) => {
  if (!verifyKey(req, res)) return;
  const stories = req.body.stories || [];
  const jobIds = stories.map(() => makeJobId());
  const imageUrls = jobIds.map(id => `mock-image-${id}`);
  res.json({ status: 'ok', job_ids: jobIds, image_urls: imageUrls });
});

// TTS voice synthesis - multipart or JSON
app.post('/tts', (req, res) => {
  if (!verifyKey(req, res)) return;
  const jobId = makeJobId();
  const audioJobId = `mock-audio-${jobId}`;

  // Copy voice reference as "generated" audio
  const srcWav = path.join(__dirname, '../data/vivo/alex-voice-ref.wav');
  const outPath = path.join(OUT_DIR, `${audioJobId}.wav`);

  try {
    if (fs.existsSync(srcWav)) {
      fs.copyFileSync(srcWav, outPath);
    }
  } catch (e) {}

  jobs[audioJobId] = { status: 'complete', type: 'audio', path: outPath };
  res.json({ status: 'queued', job_id: audioJobId, audio_job_id: audioJobId });
});

// Video render request
app.post('/briefing', (req, res) => {
  if (!verifyKey(req, res)) return;
  const jobId = makeJobId();
  const videoJobId = `mock-video-${jobId}`;

  // Use face reference mp4 as the "generated" video
  const outPath = path.join(OUT_DIR, `${videoJobId}.mp4`);

  try {
    if (fs.existsSync(FACE_REF)) {
      fs.copyFileSync(FACE_REF, outPath);
    }
  } catch (e) {}

  jobs[videoJobId] = {
    status: 'complete',
    type: 'video',
    path: outPath,
    video_job_id: videoJobId
  };

  res.json({ status: 'queued', job_id: videoJobId, video_job_id: videoJobId });
});

// Status polling
app.get('/status/:jobId', (req, res) => {
  if (!verifyKey(req, res)) return;
  const jobId = req.params.jobId;
  const job = jobs[jobId];

  if (!job) {
    // Return completed for any unknown job (optimistic)
    return res.json({
      status: 'completed',
      has_audio: true,
      audio_included: true,
      video_url: `${process.env.BASE_URL || `http://localhost:${PORT}`}/output/${jobId}.mp4`,
      audio_url: `${process.env.BASE_URL || `http://localhost:${PORT}`}/output/${jobId}.wav`
    });
  }

  const baseUrl = process.env.BASE_URL || `http://localhost:${PORT}`;
  res.json({
    status: 'completed',  // N8N workflow checks for 'completed'
    has_audio: true,
    audio_included: true,
    video_url: job.type === 'video' ? `${baseUrl}/output/${jobId}.mp4` : undefined,
    audio_url: job.type === 'audio' ? `${baseUrl}/output/${jobId}.wav` : undefined,
    duration_seconds: 60,
    processing_time_seconds: 2,
    mock: true
  });
});

// Image status
app.get('/image-status/:jobId', (req, res) => {
  const baseUrl = process.env.BASE_URL || `http://localhost:${PORT}`;
  res.json({ status: 'complete', image_url: `${baseUrl}/output/mock-image.jpg` });
});

app.listen(PORT, () => {
  console.log(`Mock GPU server running on port ${PORT}`);
  console.log(`Base URL: ${process.env.BASE_URL || `http://localhost:${PORT}`}`);
  console.log(`Face ref: ${FACE_REF} (${fs.existsSync(FACE_REF) ? 'exists' : 'MISSING'})`);
});
