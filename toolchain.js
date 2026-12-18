const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

function firstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) {
      return p;
    }
  }
  return null;
}

function findDirsMatching(parentDir, prefix) {
  try {
    if (!fs.existsSync(parentDir)) return [];
    return fs
      .readdirSync(parentDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && (!prefix || d.name.toLowerCase().startsWith(prefix.toLowerCase())))
      .map((d) => path.join(parentDir, d.name));
  } catch {
    return [];
  }
}

function detectJavaHome() {
  const isWin = process.platform === 'win32';
  const javaExe = isWin ? 'java.exe' : 'java';

  if (process.env.JAVA_HOME && fs.existsSync(path.join(process.env.JAVA_HOME, 'bin', javaExe))) {
    return process.env.JAVA_HOME;
  }

  const home = os.homedir();
  const candidates = [
    ...findDirsMatching(path.join(home, 'tools'), 'jdk'),
    ...findDirsMatching(path.join(home, 'tools', 'jdk'), ''),
    ...findDirsMatching('C:\\Program Files\\Eclipse Adoptium', 'jdk'),
    ...findDirsMatching('C:\\Program Files\\Java', 'jdk'),
    ...findDirsMatching('C:\\Program Files\\Microsoft', 'jdk'),
    '/usr/lib/jvm/java-17-openjdk-amd64',
    '/usr/lib/jvm/temurin-17-jdk-amd64',
  ];

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'bin', javaExe))) {
      return dir;
    }
  }
  return null;
}

function detectAndroidSdk() {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(home, 'tools', 'android-sdk'),
    path.join(localAppData, 'Android', 'Sdk'),
    path.join(home, 'Android', 'Sdk'),
    '/opt/android-sdk',
    '/usr/local/android-sdk',
  ];

  for (const dir of candidates) {
    if (dir && (fs.existsSync(path.join(dir, 'platforms')) || fs.existsSync(path.join(dir, 'cmdline-tools')))) {
      return dir;
    }
  }
  return null;
}

function detectGradleBin() {
  const isWin = process.platform === 'win32';
  const binName = isWin ? 'gradle.bat' : 'gradle';
  const home = os.homedir();

  const candidates = [
    process.env.GRADLE_HOME ? path.join(process.env.GRADLE_HOME, 'bin', binName) : null,
    ...findDirsMatching(path.join(home, 'tools'), 'gradle').map((d) => path.join(d, 'bin', binName)),
    ...findDirsMatching('C:\\Gradle', 'gradle').map((d) => path.join(d, 'bin', binName)),
    '/usr/bin/gradle',
    '/opt/gradle/bin/gradle',
  ];

  const found = firstExisting(candidates);
  if (found) return found;

  // Fallback to PATH
  return binName;
}

async function checkBinary(cmd, args, extraEnv = {}) {
  try {
    const isWinBat = process.platform === 'win32' && cmd.toLowerCase().endsWith('.bat');
    const execCmd = isWinBat ? 'cmd.exe' : cmd;
    const execArgs = isWinBat ? ['/d', '/c', cmd, ...args] : args;
    const { stdout, stderr } = await execFileAsync(execCmd, execArgs, {
      timeout: 15000,
      windowsHide: true,
      env: { ...process.env, ...extraEnv },
    });
    return { ok: true, output: (stdout || stderr || '').trim() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function inspectToolchain() {
  const isWin = process.platform === 'win32';
  const javaHome = detectJavaHome();
  const androidSdk = detectAndroidSdk();
  const gradleBin = detectGradleBin();

  const javaCmd = javaHome ? path.join(javaHome, 'bin', isWin ? 'java.exe' : 'java') : 'java';
  const keytoolCmd = javaHome ? path.join(javaHome, 'bin', isWin ? 'keytool.exe' : 'keytool') : 'keytool';
  const toolEnv = javaHome ? { JAVA_HOME: javaHome } : {};

  const javaCheck = await checkBinary(javaCmd, ['-version'], toolEnv);
  const keytoolCheck = await checkBinary(keytoolCmd, ['-help'], toolEnv);
  const gradleCheck = await checkBinary(gradleBin, ['--version'], toolEnv);

  let installedPlatforms = [];
  let installedBuildTools = [];
  let apksignerPath = null;
  let apksignerJar = null;

  if (androidSdk) {
    installedPlatforms = findDirsMatching(path.join(androidSdk, 'platforms'), 'android-').map((d) => path.basename(d));
    installedBuildTools = findDirsMatching(path.join(androidSdk, 'build-tools'), '').map((d) => path.basename(d));

    for (const bt of installedBuildTools.sort().reverse()) {
      const candidate = path.join(androidSdk, 'build-tools', bt, isWin ? 'apksigner.bat' : 'apksigner');
      const jarCandidate = path.join(androidSdk, 'build-tools', bt, 'lib', 'apksigner.jar');
      if (fs.existsSync(candidate)) {
        apksignerPath = candidate;
      }
      if (fs.existsSync(jarCandidate)) {
        apksignerJar = jarCandidate;
      }
      if (apksignerPath || apksignerJar) break;
    }
  }

  const compileSdk = installedPlatforms.includes('android-34')
    ? 34
    : installedPlatforms.length > 0
      ? parseInt(installedPlatforms.sort().reverse()[0].replace('android-', ''), 10) || 34
      : null;

  const ready = Boolean(
    javaCheck.ok &&
    keytoolCheck.ok &&
    gradleCheck.ok &&
    androidSdk &&
    installedPlatforms.length > 0 &&
    installedBuildTools.length > 0
  );

  const missing = [];
  if (!javaCheck.ok) missing.push('Java JDK 17+');
  if (!keytoolCheck.ok) missing.push('keytool');
  if (!gradleCheck.ok) missing.push('Gradle');
  if (!androidSdk) missing.push('Android SDK');
  else {
    if (installedPlatforms.length === 0) missing.push('Android SDK Platform (e.g. android-34)');
    if (installedBuildTools.length === 0) missing.push('Android SDK Build-Tools');
  }

  return {
    toolchainReady: ready,
    javaHome,
    javaCmd,
    keytoolCmd,
    androidSdk,
    androidCompileSdk: compileSdk,
    installedPlatforms,
    installedBuildTools,
    gradleBin,
    apksignerPath,
    apksignerJar,
    missing,
    summary: ready
      ? `Java, Gradle, and Android SDK (${installedPlatforms.join(', ')}) ready`
      : `Missing: ${missing.join(', ')}`,
  };
}

module.exports = {
  inspectToolchain,
};
