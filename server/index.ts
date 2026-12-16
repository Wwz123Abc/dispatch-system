import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import { initSchema, db } from './db.js';
import { seedDatabase } from './seed.js';
import { startBackupScheduler } from './backup.js';
import { getWecomConfig, startWecomReminderScheduler } from './wecom.js';
import { authAndMasterRouter } from './routes/authAndMaster.js';
import { projectsAndDispatchRouter } from './routes/projectsAndDispatch.js';
import { timesheetsAndSettlementRouter } from './routes/timesheetsAndSettlement.js';
import { dingtalkRouter } from './routes/dingtalk.js';
import { wecomRouter } from './routes/wecom.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  initSchema();
  if (process.env.ERS_AUTO_SEED === 'true' && process.env.ERS_NO_AUTO_SEED !== '1') {
    seedDatabase(false);
  }

  const app = express();
  app.disable('x-powered-by');
  app.use(cors());
  app.use(express.json({ limit: '5mb' }));

  // 基础安全响应头
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'engineer-resource-settlement', time: new Date().toISOString() });
  });

  app.get('/api/system/info', (_req, res) => {
    res.json({
      envLabel: process.env.ERS_ENV_LABEL || '',
      demoMode: process.env.ERS_DEMO_MODE === 'true',
      version: 'v2.3.0',
    });
  });

  // 企业微信可信域名归属校验文件动态托管（无需手工改服务器 Nginx）
  app.get(/^\/(WW_verify_[A-Za-z0-9_-]+\.txt)$/, (req, res) => {
    const reqName = req.params[0];
    const cfg = getWecomConfig();
    if (cfg.verify_filename && cfg.verify_filename === reqName && cfg.verify_content) {
      res.type('text/plain; charset=utf-8').send(cfg.verify_content);
      return;
    }
    res.status(404).send('Not Found');
  });

  app.use('/api', authAndMasterRouter);
  app.use('/api', projectsAndDispatchRouter);
  app.use('/api', dingtalkRouter);
  app.use('/api', timesheetsAndSettlementRouter);
  app.use('/api', wecomRouter);

  const distDir = path.resolve(__dirname, '..', 'dist');
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get(/^(?!\/api).*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // 全局异常兜底，防止向客户端暴露内部堆栈
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[ERS Server Error]', err);
    if (res.headersSent) return;
    res.status(err?.status || 500).json({
      error: err?.message || '服务器内部错误，请联系系统管理员',
    });
  });

  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3080);
  const host = process.env.HOST || '0.0.0.0';
  const app = createApp();
  const server = app.listen(port, host, () => {
    console.log(`ERS Server listening at http://${host}:${port}`);
  });

  // 定时执行 WAL checkpoint，防止测试/生产环境 WAL 文件无限膨胀
  const walTimer = setInterval(() => {
    try {
      db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      // ignore
    }
  }, 30 * 60 * 1000);
  walTimer.unref();

  const backupScheduler = startBackupScheduler();
  const wecomScheduler = startWecomReminderScheduler();

  const shutdown = (sig: string) => {
    console.log(`[ERS Server] Received ${sig}, checkpointing WAL and shutting down...`);
    clearInterval(walTimer);
    backupScheduler.stop();
    wecomScheduler.stop();
    server.close(() => {
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // ignore
      }
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
