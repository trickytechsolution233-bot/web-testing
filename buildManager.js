const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { v4: uuidv4 } = require('uuid');
const { inspectToolchain } = require('./toolchain');
const { validateWebsiteUrl, inspectWebsite } = require('./siteInspector');
const { generateAndroidProject } = require('./androidGenerator');

const execFileAsync = promisify(execFile);

class BuildManager {
  constructor(baseDir) {
    this.baseDir = baseDir;
    this.dataDir = path.join(baseDir, 'data');
    this.apksDir = path.join(this.dataDir, 'apks');
    this.workspacesDir = path.join(this.dataDir, 'workspaces');
    this.keystoreDir = path.join(this.dataDir, 'keystore');
    this.historyFile = path.join(this.dataDir, 'history.json');

    fs.mkdirSync(this.apksDir, { recursive: true });
    fs.mkdirSync(this.workspacesDir, { recursive: true });
    fs.mkdirSync(this.keystoreDir, { recursive: true });

    this.history = this.loadHistory();
    this.activeJobs = new Map();
    this.queue = Promise.resolve();
  }

  loadHistory() {
    try {
      if (fs.existsSync(this.historyFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
        return {
          builds: Array.isArray(parsed.builds) ? parsed.builds : [],
          downloads: Array.isArray(parsed.downloads) ? parsed.downloads : [],
        };
      }
    } catch {
      // Ignore corrupt history and reinitialize
    }
    return { builds: [], downloads: [] };
  }

  saveHistory() {
    const tmpFile = this.historyFile + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(this.history, null, 2), 'utf8');
    fs.renameSync(tmpFile, this.historyFile);
  }

  async ensureSigningCredentials(toolchain) {
    if (
      process.env.KEYSTORE_PATH &&
      process.env.KEYSTORE_PASSWORD &&
      process.env.KEY_ALIAS &&
      process.env.KEY_PASSWORD
    ) {
      if (!fs.existsSync(process.env.KEYSTORE_PATH)) {
        throw new Error('Configured KEYSTORE_PATH does not exist on server.');
      }
      return {
        storeFile: process.env.KEYSTORE_PATH,
        storePassword: process.env.KEYSTORE_PASSWORD,
        keyAlias: process.env.KEY_ALIAS,
        keyPassword: process.env.KEY_PASSWORD,
      };
    }

    const metaPath = path.join(this.keystoreDir, 'keystore-meta.json');
    const ksPath = path.join(this.keystoreDir, 'web2apk-release.jks');

    if (fs.existsSync(ksPath) && fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      return {
        storeFile: ksPath,
        storePassword: meta.storePassword,
        keyAlias: meta.keyAlias,
        keyPassword: meta.keyPassword,
      };
    }

    const storePassword = crypto.randomBytes(20).toString('hex');
    const keyPassword = storePassword; // PKCS12 uses identical store/key pass cleanly
    const keyAlias = 'web2apk_release';

    const env = { ...process.env };
    if (toolchain.javaHome) {
      env.JAVA_HOME = toolchain.javaHome;
    }

    await execFileAsync(
      toolchain.keytoolCmd,
      [
        '-genkeypair',
        '-v',
        '-keystore',
        ksPath,
        '-storetype',
        'PKCS12',
        '-alias',
        keyAlias,
        '-keyalg',
        'RSA',
        '-keysize',
        '2048',
        '-validity',
        '10000',
        '-storepass',
        storePassword,
        '-keypass',
        keyPassword,
        '-dname',
        'CN=Web2APK Studio, OU=Mobile Build Pipeline, O=Web2APK, L=Cloud, ST=App, C=US',
      ],
      { env, timeout: 30000, windowsHide: true }
    );

    fs.writeFileSync(
      metaPath,
      JSON.stringify({ keyAlias, storePassword, keyPassword }, null, 2),
      { mode: 0o600 }
    );

    return { storeFile: ksPath, storePassword, keyAlias, keyPassword };
  }

  validateConfig(raw) {
    const allowCleartext = raw.allowCleartext === true || raw.allowCleartext === 'true';
    const urlCheck = validateWebsiteUrl(raw.websiteUrl, allowCleartext);
    if (!urlCheck.valid) {
      throw new Error(urlCheck.error);
    }

    const appName = String(raw.appName || '').trim();
    if (appName.length < 2 || appName.length > 40) {
      throw new Error('App Name must be between 2 and 40 characters.');
    }

    const packageName = String(raw.packageName || '').trim();
    if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(packageName)) {
      throw new Error('Invalid App Package Name. Use reverse-domain notation like com.example.myapp.');
    }
    const reservedWords = new Set([
      'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class',
      'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'final',
      'finally', 'float', 'for', 'goto', 'if', 'implements', 'import', 'instanceof', 'int',
      'interface', 'long', 'native', 'new', 'package', 'private', 'protected', 'public',
      'return', 'short', 'static', 'strictfp', 'super', 'switch', 'synchronized', 'this',
      'throw', 'throws', 'transient', 'try', 'void', 'volatile', 'while',
    ]);
    for (const seg of packageName.split('.')) {
      if (reservedWords.has(seg)) {
        throw new Error(`Package segment "${seg}" is a Java reserved keyword.`);
      }
    }

    const appVersion = String(raw.appVersion || '1.0.0').trim();
    if (!/^[0-9]+\.[0-9]+(\.[0-9]+)?(-[a-zA-Z0-9.]+)?$/.test(appVersion)) {
      throw new Error('Invalid App Version. Use format like 1.0.0');
    }

    const versionCode = Math.max(1, Math.min(2100000000, parseInt(raw.versionCode, 10) || 1));

    const externalLinks = ['external_browser', 'in_app', 'block_external'].includes(raw.externalLinks)
      ? raw.externalLinks
      : 'external_browser';

    const orientation = ['unspecified', 'portrait', 'landscape'].includes(raw.orientation)
      ? raw.orientation
      : 'unspecified';

    const toBool = (v, def) => (v === undefined ? def : v === true || v === 'true');

    return {
      websiteUrl: urlCheck.url.toString(),
      appName,
      packageName,
      appVersion,
      versionCode,
      themeColor: String(raw.themeColor || '#7C3AED'),
      splashBgColor: String(raw.splashBgColor || '#0F0A1E'),
      splashTagline: String(raw.splashTagline || '').trim().slice(0, 60),
      splashScreen: toBool(raw.splashScreen, true),
      fullscreenMode: toBool(raw.fullscreenMode, false),
      pullToRefresh: toBool(raw.pullToRefresh, true),
      backNavigation: toBool(raw.backNavigation, true),
      loadingIndicator: toBool(raw.loadingIndicator, true),
      offlineDetection: toBool(raw.offlineDetection, true),
      javascriptEnabled: toBool(raw.javascriptEnabled, true),
      allowCleartext,
      externalLinks,
      orientation,
    };
  }

  enqueueBuild(rawConfig, iconBuffer) {
    const config = this.validateConfig(rawConfig);
    const id = uuidv4();
    const job = {
      id,
      status: 'queued',
      progress: 4,
      currentStep: 'validate_url',
      config,
      logs: [`[${new Date().toISOString()}] Build queued for ${config.appName} (${config.packageName})`],
      error: null,
      apk: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      durationMs: null,
    };

    this.activeJobs.set(id, job);
    this.upsertBuildHistory(job);

    this.queue = this.queue
      .then(() => this.executeBuild(job, iconBuffer))
      .catch(() => {
        // Error already recorded on job
      });

    return this.sanitizeJob(job);
  }

  log(job, message) {
    const line = `[${new Date().toISOString().slice(11, 19)}] ${message}`;
    job.logs.push(line);
    if (job.logs.length > 400) {
      job.logs.shift();
    }
  }

  setStep(job, step, progress, message) {
    job.currentStep = step;
    job.progress = progress;
    if (message) this.log(job, message);
  }

  sanitizeBuildError(rawMessage, signingCreds) {
    let msg = String(rawMessage || 'Unknown build failure');
    if (signingCreds) {
      msg = msg
        .split(signingCreds.storePassword).join('[REDACTED]')
        .split(signingCreds.keyPassword).join('[REDACTED]')
        .split(signingCreds.storeFile).join('[KEYSTORE]');
    }
    if (msg.includes('Could not resolve') || msg.includes('UnknownHostException')) {
      return 'Gradle could not download Android dependencies. Check server internet connectivity and Maven access.';
    }
    if (msg.includes('SDK location not found') || msg.includes('ANDROID_HOME')) {
      return 'Android SDK was not detected on the server. Verify ANDROID_HOME configuration.';
    }
    if (msg.includes('Installed Build Tools revision') || msg.includes('license')) {
      return 'Android SDK platform or licenses need to be accepted on the server.';
    }
    return msg.slice(0, 600);
  }

  async executeBuild(job, iconBuffer) {
    const startedAt = Date.now();
    const projectDir = path.join(this.workspacesDir, job.id);
    let signingCreds = null;

    job.status = 'running';

    try {
      this.setStep(job, 'validate_url', 10, `Validated target URL: ${job.config.websiteUrl}`);

      const toolchain = await inspectToolchain();
      if (!toolchain.toolchainReady) {
        throw new Error(`Server build toolchain incomplete. ${toolchain.summary}`);
      }

      this.setStep(job, 'fetch_metadata', 18, 'Inspecting target website availability...');
      const siteInfo = await inspectWebsite(job.config.websiteUrl, job.config.allowCleartext);
      this.log(
        job,
        siteInfo.reachable
          ? `Site reachable (HTTP ${siteInfo.statusCode}), title="${siteInfo.title}"`
          : `Site unreachable during pre-check (${siteInfo.warning || 'timeout'}); continuing with configured URL.`
      );

      this.setStep(job, 'generate_project', 28, 'Scaffolding Android Gradle project...');
      fs.mkdirSync(projectDir, { recursive: true });

      this.setStep(job, 'configure_webview', 38, 'Configuring WebView, navigation, splash, and offline module...');
      this.setStep(job, 'configure_identity', 46, `Applying package ${job.config.packageName} v${job.config.appVersion}...`);
      this.setStep(job, 'prepare_icon', 54, 'Generating mipmap launcher icons & splash assets...');
      this.setStep(job, 'configure_manifest', 62, 'Writing AndroidManifest permissions & network security...');

      await generateAndroidProject({
        projectDir,
        config: job.config,
        iconBuffer,
        compileSdk: toolchain.androidCompileSdk || 34,
      });

      this.setStep(job, 'gradle_build', 70, 'Preparing server signing credentials & starting Gradle assembleRelease...');
      signingCreds = await this.ensureSigningCredentials(toolchain);

      await this.runGradleRelease(job, projectDir, toolchain, signingCreds);

      const builtApkPath = path.join(projectDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
      if (!fs.existsSync(builtApkPath)) {
        throw new Error('Gradle finished without producing app-release.apk.');
      }

      const stat = fs.statSync(builtApkPath);
      if (stat.size < 50 * 1024) {
        throw new Error('Generated APK file is unexpectedly small or corrupted.');
      }

      if (toolchain.apksignerJar) {
        this.log(job, 'Verifying APK signature with apksigner...');
        await execFileAsync(toolchain.javaCmd, ['-jar', toolchain.apksignerJar, 'verify', '--verbose', builtApkPath], {
          env: { ...process.env, JAVA_HOME: toolchain.javaHome || process.env.JAVA_HOME },
          timeout: 30000,
          windowsHide: true,
        });
        this.log(job, 'APK signature verified successfully.');
      } else if (toolchain.apksignerPath) {
        this.log(job, 'Verifying APK signature with apksigner...');
        await execFileAsync(toolchain.apksignerPath, ['verify', '--verbose', builtApkPath], {
          env: { ...process.env, JAVA_HOME: toolchain.javaHome || process.env.JAVA_HOME },
          timeout: 30000,
          windowsHide: true,
        });
        this.log(job, 'APK signature verified successfully.');
      }

      const safeName = job.config.appName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'web2apk';
      const apkFilename = `${safeName}-v${job.config.appVersion}-release.apk`;
      const apkDestDir = path.join(this.apksDir, job.id);
      fs.mkdirSync(apkDestDir, { recursive: true });
      const apkDestPath = path.join(apkDestDir, apkFilename);

      fs.copyFileSync(builtApkPath, apkDestPath);

      const sha256 = await this.computeSha256(apkDestPath);

      job.status = 'success';
      job.durationMs = Date.now() - startedAt;
      job.finishedAt = new Date().toISOString();
      job.apk = {
        filename: apkFilename,
        filePath: apkDestPath,
        size: stat.size,
        sha256,
      };
      this.setStep(job, 'ready', 100, `Signed release APK ready: ${apkFilename} (${(stat.size / (1024 * 1024)).toFixed(2)} MB)`);
      this.upsertBuildHistory(job);
    } catch (err) {
      job.status = 'failed';
      job.durationMs = Date.now() - startedAt;
      job.finishedAt = new Date().toISOString();
      job.error = this.sanitizeBuildError(err.message, signingCreds);
      this.log(job, `ERROR: ${job.error}`);
      this.upsertBuildHistory(job);
    } finally {
      // Clean temporary build workspace
      try {
        fs.rmSync(projectDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }

  runGradleRelease(job, projectDir, toolchain, signingCreds) {
    return new Promise((resolve, reject) => {
      const env = {
        ...process.env,
        JAVA_HOME: toolchain.javaHome || process.env.JAVA_HOME,
        ANDROID_HOME: toolchain.androidSdk,
        ANDROID_SDK_ROOT: toolchain.androidSdk,
        WEB2APK_STORE_FILE: signingCreds.storeFile,
        WEB2APK_STORE_PASSWORD: signingCreds.storePassword,
        WEB2APK_KEY_ALIAS: signingCreds.keyAlias,
        WEB2APK_KEY_PASSWORD: signingCreds.keyPassword,
      };

      const isWin = process.platform === 'win32';
      const args = ['assembleRelease', '--no-daemon', '--stacktrace'];

      const spawnCmd = isWin ? 'cmd.exe' : toolchain.gradleBin;
      const spawnArgs = isWin ? ['/d', '/c', toolchain.gradleBin, ...args] : args;

      const child = spawn(spawnCmd, spawnArgs, {
        cwd: projectDir,
        env,
        shell: false,
        windowsHide: true,
      });

      let tailError = '';
      let capturingFailure = false;
      const handleChunk = (chunk) => {
        const text = chunk.toString('utf8');
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trimEnd();
          if (!line) continue;
          const redacted = line
            .split(signingCreds.storePassword).join('[REDACTED]')
            .split(signingCreds.storeFile).join('[KEYSTORE]');
          this.log(job, redacted);

          if (line.includes('Task :app:')) {
            job.progress = Math.min(95, Math.max(job.progress, 75) + 2);
          }
          if (line.includes('FAILURE:') || line.includes('Execution failed for task')) {
            capturingFailure = true;
          }
          if (capturingFailure && tailError.length < 1200 && !line.startsWith('\tat ')) {
            tailError += redacted + '\n';
          }
        }
      };

      child.stdout.on('data', handleChunk);
      child.stderr.on('data', handleChunk);

      child.on('error', (err) => {
        reject(new Error(`Failed to invoke Gradle: ${err.message}`));
      });

      child.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(tailError.trim() || `Gradle exited with status code ${code}`));
        }
      });
    });
  }

  computeSha256(filePath) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(filePath);
      stream.on('data', (d) => hash.update(d));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
  }

  upsertBuildHistory(job) {
    const entry = {
      id: job.id,
      status: job.status,
      appName: job.config.appName,
      packageName: job.config.packageName,
      appVersion: job.config.appVersion,
      versionCode: job.config.versionCode,
      websiteUrl: job.config.websiteUrl,
      apkFilename: job.apk ? job.apk.filename : null,
      apkPath: job.apk ? job.apk.filePath : null,
      apkSize: job.apk ? job.apk.size : null,
      sha256: job.apk ? job.apk.sha256 : null,
      error: job.error,
      durationMs: job.durationMs,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
    };

    const idx = this.history.builds.findIndex((b) => b.id === job.id);
    if (idx >= 0) {
      this.history.builds[idx] = entry;
    } else {
      this.history.builds.unshift(entry);
    }
    if (this.history.builds.length > 50) {
      this.history.builds.length = 50;
    }
    this.saveHistory();
  }

  sanitizeJob(job) {
    return {
      id: job.id,
      status: job.status,
      progress: job.progress,
      currentStep: job.currentStep,
      config: {
        appName: job.config.appName,
        packageName: job.config.packageName,
        appVersion: job.config.appVersion,
        versionCode: job.config.versionCode,
        websiteUrl: job.config.websiteUrl,
      },
      logs: job.logs,
      error: job.error,
      apk: job.apk
        ? {
            filename: job.apk.filename,
            size: job.apk.size,
            sha256: job.apk.sha256,
          }
        : null,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
      durationMs: job.durationMs,
    };
  }

  getJob(id) {
    const active = this.activeJobs.get(id);
    if (active) {
      return this.sanitizeJob(active);
    }
    const hist = this.history.builds.find((b) => b.id === id);
    if (!hist) return null;

    return {
      id: hist.id,
      status: hist.status,
      progress: hist.status === 'success' ? 100 : 0,
      currentStep: hist.status === 'success' ? 'ready' : 'gradle_build',
      config: {
        appName: hist.appName,
        packageName: hist.packageName,
        appVersion: hist.appVersion,
        versionCode: hist.versionCode,
        websiteUrl: hist.websiteUrl,
      },
      logs: [],
      error: hist.error,
      apk: hist.apkFilename
        ? {
            filename: hist.apkFilename,
            size: hist.apkSize,
            sha256: hist.sha256,
          }
        : null,
      createdAt: hist.createdAt,
      finishedAt: hist.finishedAt,
      durationMs: hist.durationMs,
    };
  }

  getApkForDownload(id) {
    const active = this.activeJobs.get(id);
    if (active && active.status === 'success' && active.apk && fs.existsSync(active.apk.filePath)) {
      return {
        buildId: active.id,
        appName: active.config.appName,
        packageName: active.config.packageName,
        appVersion: active.config.appVersion,
        filename: active.apk.filename,
        filePath: active.apk.filePath,
        size: active.apk.size,
      };
    }
    const hist = this.history.builds.find((b) => b.id === id);
    if (hist && hist.status === 'success' && hist.apkPath && fs.existsSync(hist.apkPath)) {
      return {
        buildId: hist.id,
        appName: hist.appName,
        packageName: hist.packageName,
        appVersion: hist.appVersion,
        filename: hist.apkFilename,
        filePath: hist.apkPath,
        size: hist.apkSize,
      };
    }
    return null;
  }

  recordDownload(apkInfo) {
    this.history.downloads.unshift({
      id: uuidv4(),
      buildId: apkInfo.buildId,
      appName: apkInfo.appName,
      packageName: apkInfo.packageName,
      appVersion: apkInfo.appVersion,
      filename: apkInfo.filename,
      size: apkInfo.size,
      downloadedAt: new Date().toISOString(),
    });
    if (this.history.downloads.length > 100) {
      this.history.downloads.length = 100;
    }
    this.saveHistory();
  }

  listBuildHistory() {
    return this.history.builds.map((b) => ({
      id: b.id,
      status: b.status,
      appName: b.appName,
      packageName: b.packageName,
      appVersion: b.appVersion,
      versionCode: b.versionCode,
      websiteUrl: b.websiteUrl,
      apkFilename: b.apkFilename,
      apkSize: b.apkSize,
      apkAvailable: Boolean(b.apkPath && fs.existsSync(b.apkPath)),
      error: b.error,
      durationMs: b.durationMs,
      createdAt: b.createdAt,
      finishedAt: b.finishedAt,
    }));
  }

  listDownloadHistory() {
    return this.history.downloads.map((d) => {
      const build = this.history.builds.find((b) => b.id === d.buildId);
      return {
        ...d,
        apkAvailable: Boolean(build && build.apkPath && fs.existsSync(build.apkPath)),
      };
    });
  }
}

module.exports = {
  BuildManager,
};
