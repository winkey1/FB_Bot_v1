/**
 * Manager Puppeteer yang menyediakan:
 * - startCreateSessions(userId, accounts)
 * - startJoinGroups(userId, sessionIds, groupLinks)
 * - startPostAndComment(userId, sessionIds, imagePath, commentText)
 * - stopAll() untuk meminta stop secara gracefull
 *
 * Catatan penting:
 * - File ini dijalankan pada server Node (bukan serverless). Pastikan deploy di server yang mendukung proses jangka panjang.
 * - Gunakan DATA_DIR dari env. Pastikan folder ada dan writable.
 */

import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import puppeteer, { Browser, Page } from 'puppeteer';

const DATA_DIR = process.env.DATA_DIR || './data';
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

type Account = { nomorAkun: string; email: string; password: string };



const JOBS: Map<string, {
  browsers: Browser[],
  stopRequested: boolean
}> = new Map();

function sanitizeName(s: string) {
  return s.replace(/[^a-z0-9_.@-]/ig, '_');
}

// fungsi util delay
function delay(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// membuat folder user
function ensureUserDir(userId: string) {
  const dir = path.join(DATA_DIR, userId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export async function startCreateSessions(userId: string, accounts: Account[], concurrency: number) {
  const jobId = uuidv4();
  JOBS.set(jobId, { browsers: [], stopRequested: false });
  const job = JOBS.get(jobId)!;

  const userDir = ensureUserDir(userId);
  let index = 0;
  const results: { 
  nomorAkun: string; 
  email: string; 
  ok: boolean; 
  message?: string; 
  path?: string 
}[] = [];

  async function worker() {
    while (index < accounts.length && !job.stopRequested) {
      const i = index++;
      const acc = accounts[i];
      const sessName = sanitizeName(acc.nomorAkun);
      const sessionPath = path.join(userDir, sessName);

      try {
        // pastikan folder ada
        if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath, { recursive: true });

        const browser = await puppeteer.launch({
          headless: false,
          userDataDir: sessionPath,
          args: ['--no-sandbox', '--disable-setuid-sandbox']
        });
        job.browsers.push(browser);

        const page = await browser.newPage();
        await page.goto('https://www.facebook.com', { waitUntil: 'networkidle2', timeout: 30000 }).catch(()=>{});
        // isi form login Facebook (selector standar)
        try {
          await page.waitForSelector('#email', { timeout: 10000 });
          await page.type('#email', acc.email, { delay: 200 });
          await page.type('#pass', acc.password, { delay: 200 });
          await page.keyboard.press('Enter');
          // tunggu navigasi atau delay fallback
          await Promise.race([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 20000 }).catch(()=>{}),
            delay(8000)
          ]);
          // beri waktu 15 detik sesuai requirement
          await delay(15000);
          results.push({ 
            nomorAkun: acc.nomorAkun,  // ✅ konsisten
            email: acc.email, 
            ok: true, 
            path: sessionPath 
          });
        } catch (err) {
          results.push({ 
          nomorAkun: acc.nomorAkun, 
          email: acc.email, 
          ok: false, 
          message: 'Gagal login atau selector berubah' 
        });

        }

        // tutup browser untuk menulis userDataDir ke disk; session akan tersimpan di folder
        await browser.close();
        // hapus browser dari job.browsers
        job.browsers = job.browsers.filter(b => b !== browser);
      } catch (err: any) {
        results.push({ 
          nomorAkun: acc.nomorAkun, 
          email: acc.email, 
          ok: false, 
          message: 'Gagal login atau selector berubah' 
        });

      }

      // jika diminta stop, break
      if (job.stopRequested) break;
    }
  }

  // jalankan worker sesuai concurrency
  const workers = Array.from({ length: concurrency }, () => worker());
  await Promise.all(workers);

  JOBS.delete(jobId);
  return { jobId, results };
}

export async function startJoinGroups(
  userId: string,
  sessionNames: string[],
  groupLinks: string[],
  groupLimit: number,
  concurrency: number
) {
  const jobId = uuidv4();
  JOBS.set(jobId, { browsers: [], stopRequested: false });
  const job = JOBS.get(jobId)!;

  const userDir = ensureUserDir(userId);
  const results: any[] = [];

  for (const sessName of sessionNames) {
    if (job.stopRequested) break;
    const sessionPath = path.join(userDir, sanitizeName(sessName));

    let sessionSuccess = 0;
    let sessionFail = 0;
    const sessionResults: any[] = [];

    if (!fs.existsSync(sessionPath)) {
      results.push({
        session: sessName,
        ok: false,
        message: 'Session folder tidak ditemukan',
        summary: { success: 0, failed: 1, total: 1 },
        groups: []
      });
      continue;
    }

    const browser = await puppeteer.launch({
      headless: false,
      userDataDir: sessionPath,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    job.browsers.push(browser);

    try {
      const page = await browser.newPage();
      for (let i = 0; i < Math.min(groupLinks.length, groupLimit); i++) {
        if (job.stopRequested) break;
        const link = groupLinks[i];
        try {
          await page.goto(link, { waitUntil: 'networkidle2', timeout: 30000 });

          const allButtons = await page.$$('button');
          let joined = false;
          for (const b of allButtons) {
            const text = await page.evaluate(el => el.textContent, b);
            if (!text) continue;
            const lower = text.toLowerCase();
            if (lower.includes('gabung') || lower.includes('join')) {
              await b.click().catch(() => {});
              await delay(3000);
              joined = true;
              break;
            }
          }

          sessionResults.push({ group: link, ok: joined });
          if (joined) sessionSuccess++;
          else sessionFail++;
        } catch (err: any) {
          sessionResults.push({ group: link, ok: false, message: err.message });
          sessionFail++;
        }
      }
    } finally {
      await browser.close();
      job.browsers = job.browsers.filter(b => b !== browser);
    }

    results.push({
      nomor_akun: sessName, // <== kalau sessionName = email, bisa map ke nomor_akun dari DB
      session: sessName,
      groups: sessionResults,
      summary: {
        success: sessionSuccess,
        failed: sessionFail,
        total: sessionSuccess + sessionFail,
      }
    });
  }

  JOBS.delete(jobId);
  return { jobId, results };
}


async function postCommentDirectly(page: Page, text: string) {
  const COMMENT_TEXTBOX_SELECTOR = 'div[aria-label="Komentari sebagai Peserta anonim"][role="textbox"]';

  try {
    const commentTextbox = await page.waitForSelector(COMMENT_TEXTBOX_SELECTOR, { visible: true, timeout: 15000 });
    if (!commentTextbox) return false;

    await commentTextbox.focus(); // fokus dulu ke textbox
    await page.keyboard.type(text, { delay: 80 }); // ketik isi komentar
    await delay(5000);
    await page.keyboard.press('Enter'); // kirim komentar

    return true;
  } catch (error) {
    console.error("⚠️ Gagal mengirim komentar:", error);
    return false;
  }
}


async function attemptPostingWithRetries(
  page: Page,
  imagePath: string,
  text: string,
  job: { stopRequested: boolean }
): Promise<{ ok: boolean; message: string; comment?: boolean }> {
  const MAX_ATTEMPTS = 3;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (job.stopRequested) return { ok: false, message: "Stopped" };

    try {
      // klik tombol "Postingan Anonim" kalau ada
      const anonBtn = await page.waitForSelector("xpath///span[text()='Postingan Anonim']", { timeout: 10000 }).catch(()=>null);
      if (job.stopRequested) return { ok: false, message: "Stopped" };
      if (anonBtn) await anonBtn.click().catch(()=>{});

      const createAnonBtn = await page.waitForSelector("xpath///span[text()='Buat Postingan Anonim']", { timeout: 10000 }).catch(()=>null);
      if (job.stopRequested) return { ok: false, message: "Stopped" };
      if (createAnonBtn) await createAnonBtn.click().catch(()=>{});

      const textAreaSelector = 'div[aria-placeholder="Kirim postingan anonim..."]';
      await page.waitForSelector(textAreaSelector, { visible: true, timeout: 10000 }).catch(()=>{});
      if (job.stopRequested) return { ok: false, message: "Stopped" };

      // pilih gambar
      const [fileChooser] = await Promise.all([
        page.waitForFileChooser({ timeout: 10000 }),
        page.click('div[aria-label="Foto/video"]').catch(()=>{})
      ]);
      if (job.stopRequested) return { ok: false, message: "Stopped" };
      if (fileChooser) await fileChooser.accept([imagePath]);

      // tunggu tombol "Kirim" aktif
      const postButtonSelector = 'div[aria-label="Kirim"][role="button"]:not([aria-disabled="true"])';
      await page.waitForSelector(postButtonSelector, { visible: true, timeout: 60000 });
      await page.click(postButtonSelector);

      // komentar
      const commentOk = await postCommentDirectly(page, text);

      return commentOk
        ? { ok: true, message: "Postingan dan komentar berhasil", comment: true }
        : { ok: true, message: "Postingan berhasil, komentar gagal", comment: false };

    } catch (err) {
      if (job.stopRequested) return { ok: false, message: "Stopped" };
      if (attempt < MAX_ATTEMPTS) {
        await page.reload({ waitUntil: 'networkidle2' }).catch(()=>{});
        await delay(5000);
      } else {
        return { ok: false, message: String(err) };
      }
    }
  }

  return { ok: false, message: "Max attempts reached" };
}



export async function startPostAndComment(
  userId: string,
  sessionNames: string[],
  imagePath: string,
  commentText: string,
  concurrency: number
) {
  const jobId = uuidv4();
  JOBS.set(jobId, { browsers: [], stopRequested: false });
  const job = JOBS.get(jobId)!;
  const userDir = ensureUserDir(userId);

  const results: any[] = [];
  let idx = 0;

  async function worker() {
    while (idx < sessionNames.length && !job.stopRequested) {
      const i = idx++;
      const sessName = sessionNames[i];
      const sessionPath = path.join(userDir, sanitizeName(sessName));

      let success = 0, failed = 0;
      const sessionResults: any[] = [];

      if (!fs.existsSync(sessionPath)) {
        results.push({
          session: sessName,
          ok: false,
          message: 'session tidak ditemukan',
          summary: { success: 0, failed: 1, total: 1 },
          groups: []
        });
        continue;
      }

      const browser = await puppeteer.launch({
        headless: false,
        userDataDir: sessionPath,
        args: ['--no-sandbox', '--disable-setuid-sandbox']
      });
      job.browsers.push(browser);

      try {
        const page = await browser.newPage();
        page.on('dialog', async dialog => {
          await dialog.accept().catch(()=>{});
        });

        if (job.stopRequested) break;
        await page.goto('https://www.facebook.com/groups/feed/', { waitUntil: 'networkidle2', timeout: 30000 }).catch(()=>{});

        try {
          const pinnedXPath = "//a[.//i]";
          await page.waitForSelector(`xpath/${pinnedXPath}`, { timeout: 30000 }).catch(()=>null);
          if (job.stopRequested) break;

          const linkElements = await page.$$(`xpath/${pinnedXPath}`);
          const urlsPattern = /facebook\.com\/groups\/\d+\/?$/;
          const urls: string[] = [];
          for (const link of linkElements) {
            const url = await page.evaluate(el => (el as HTMLAnchorElement).href, link);
            if (urlsPattern.test(url)) urls.push(url);
          }

          for (const url of urls) {
            if (job.stopRequested) break;
            await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 }).catch(()=>{});
            if (job.stopRequested) break;

            const result = await attemptPostingWithRetries(page, imagePath, commentText, job);
            sessionResults.push({ group: url, ...result });

            if (result.ok) success++;
            else failed++;

            await delay(5000);
          }
        } catch {
          failed++;
          sessionResults.push({ ok: false, message: 'Gagal ambil pinned groups' });
        }
      } finally {
        await browser.close().catch(()=>{});
        job.browsers = job.browsers.filter(b => b !== browser);
      }

      results.push({
        nomor_akun: sessName, 
        session: sessName,
        groups: sessionResults,
        summary: { success, failed, total: success + failed }
      });
    }
  }

  const workers = Array.from({ length: concurrency }, () => worker());
  await Promise.all(workers);

  JOBS.delete(jobId);
  return { jobId, results };
}


export async function stopAll() {
  const results: { jobId: string, closed: string[], killed: string[] }[] = [];

  for (const [id, j] of JOBS.entries()) {
    j.stopRequested = true;
    const closed: string[] = [];
    const killed: string[] = [];

    for (const b of j.browsers) {
      try {
        await b.close();
        closed.push("closed");
      } catch {
        const proc = b.process();
        if (proc) {
          try { 
            proc.kill('SIGKILL'); 
            killed.push("killed");
          } catch {
            killed.push("kill-failed");
          }
        }
      }
    }

    results.push({ jobId: id, closed, killed });
  }

  JOBS.clear();
  return { stopped: results };
}

