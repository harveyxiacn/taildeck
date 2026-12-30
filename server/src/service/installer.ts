import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execBin, getAppDataDir } from '../platform/env.js';

export interface ServiceResult {
  platform: string;
  targetPath: string;
  message: string;
}

function getCliEntry(): string {
  // Compiled dist/cli.js next to dist/service/installer.js
  return path.resolve(new URL('../cli.js', import.meta.url).pathname);
}

export async function installAutoStartService(): Promise<ServiceResult> {
  const nodeBin = process.execPath;
  const cliPath = getCliEntry();
  const logDir = path.join(getAppDataDir(), 'logs');
  fs.mkdirSync(logDir, { recursive: true });

  if (process.platform === 'darwin') {
    const plistDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
    fs.mkdirSync(plistDir, { recursive: true });
    const plistPath = path.join(plistDir, 'dev.taildeck.agent.plist');
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.taildeck.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${cliPath}</string>
    <string>start</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${path.join(logDir, 'taildeck.out.log')}</string>
  <key>StandardErrorPath</key>
  <string>${path.join(logDir, 'taildeck.err.log')}</string>
</dict>
</plist>
`;
    fs.writeFileSync(plistPath, plist, 'utf8');
    await execBin('launchctl', ['unload', plistPath]).catch(() => undefined);
    const loadRes = await execBin('launchctl', ['load', '-w', plistPath]);
    return {
      platform: 'darwin',
      targetPath: plistPath,
      message:
        loadRes.code === 0
          ? '已安装并启动 macOS LaunchAgent（开机自启）'
          : `已写入 plist，但 launchctl load 返回 ${loadRes.code}: ${loadRes.stderr}`,
    };
  }

  if (process.platform === 'linux') {
    const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
    fs.mkdirSync(unitDir, { recursive: true });
    const unitPath = path.join(unitDir, 'taildeck.service');
    const unit = `[Unit]
Description=TailDeck Remote Agent Workbench
After=network-online.target

[Service]
Type=simple
ExecStart=${nodeBin} ${cliPath} start
Restart=on-failure
RestartSec=3
Environment=PATH=${process.env.PATH || '/usr/local/bin:/usr/bin:/bin'}

[Install]
WantedBy=default.target
`;
    fs.writeFileSync(unitPath, unit, 'utf8');
    await execBin('systemctl', ['--user', 'daemon-reload']);
    const en = await execBin('systemctl', ['--user', 'enable', '--now', 'taildeck.service']);
    return {
      platform: 'linux',
      targetPath: unitPath,
      message:
        en.code === 0
          ? '已安装并启动 systemd --user 服务（适用于 Ubuntu / CachyOS / Arch）'
          : `已写入 unit，但 systemctl 返回 ${en.code}: ${en.stderr}`,
    };
  }

  if (process.platform === 'win32') {
    const scriptDir = getAppDataDir();
    fs.mkdirSync(scriptDir, { recursive: true });
    const cmdPath = path.join(scriptDir, 'start-taildeck.cmd');
    const vbsPath = path.join(scriptDir, 'start-taildeck.vbs');
    fs.writeFileSync(cmdPath, `@echo off\r\n"${nodeBin}" "${cliPath}" start >> "${path.join(logDir, 'taildeck.log')}" 2>&1\r\n`, 'utf8');
    fs.writeFileSync(
      vbsPath,
      `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run """${cmdPath}""", 0, False\r\n`,
      'utf8'
    );
    const sch = await execBin('schtasks.exe', [
      '/Create',
      '/F',
      '/TN',
      'TailDeck',
      '/SC',
      'ONLOGON',
      '/TR',
      `wscript.exe "${vbsPath}"`,
    ]);
    return {
      platform: 'win32',
      targetPath: vbsPath,
      message:
        sch.code === 0
          ? '已注册 Windows 登录计划任务 TailDeck（后台静默自启）'
          : `已生成启动脚本，但 schtasks 返回 ${sch.code}: ${sch.stderr}`,
    };
  }

  throw new Error(`暂不支持该平台的自启安装: ${process.platform}`);
}

export async function uninstallAutoStartService(): Promise<ServiceResult> {
  if (process.platform === 'darwin') {
    const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', 'dev.taildeck.agent.plist');
    await execBin('launchctl', ['unload', '-w', plistPath]).catch(() => undefined);
    if (fs.existsSync(plistPath)) fs.unlinkSync(plistPath);
    return { platform: 'darwin', targetPath: plistPath, message: '已卸载 macOS LaunchAgent' };
  }
  if (process.platform === 'linux') {
    const unitPath = path.join(os.homedir(), '.config', 'systemd', 'user', 'taildeck.service');
    await execBin('systemctl', ['--user', 'disable', '--now', 'taildeck.service']).catch(() => undefined);
    if (fs.existsSync(unitPath)) fs.unlinkSync(unitPath);
    await execBin('systemctl', ['--user', 'daemon-reload']).catch(() => undefined);
    return { platform: 'linux', targetPath: unitPath, message: '已卸载 systemd --user 服务' };
  }
  if (process.platform === 'win32') {
    await execBin('schtasks.exe', ['/Delete', '/F', '/TN', 'TailDeck']).catch(() => undefined);
    const vbsPath = path.join(getAppDataDir(), 'start-taildeck.vbs');
    if (fs.existsSync(vbsPath)) fs.unlinkSync(vbsPath);
    return { platform: 'win32', targetPath: vbsPath, message: '已卸载 Windows 计划任务 TailDeck' };
  }
  throw new Error(`暂不支持该平台: ${process.platform}`);
}

export async function getAutoStartServiceStatus(): Promise<{ installed: boolean; detail: string }> {
  if (process.platform === 'darwin') {
    const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', 'dev.taildeck.agent.plist');
    const installed = fs.existsSync(plistPath);
    const res = await execBin('launchctl', ['list', 'dev.taildeck.agent']).catch(() => ({ code: 1, stdout: '', stderr: '' }));
    return { installed, detail: installed ? (res.code === 0 ? 'running' : 'installed (stopped)') : 'not installed' };
  }
  if (process.platform === 'linux') {
    const unitPath = path.join(os.homedir(), '.config', 'systemd', 'user', 'taildeck.service');
    const installed = fs.existsSync(unitPath);
    const res = await execBin('systemctl', ['--user', 'is-active', 'taildeck.service']).catch(() => ({ code: 1, stdout: '', stderr: '' }));
    return { installed, detail: res.stdout.trim() || (installed ? 'installed' : 'not installed') };
  }
  if (process.platform === 'win32') {
    const res = await execBin('schtasks.exe', ['/Query', '/TN', 'TailDeck']).catch(() => ({ code: 1, stdout: '', stderr: '' }));
    return { installed: res.code === 0, detail: res.code === 0 ? 'registered' : 'not installed' };
  }
  return { installed: false, detail: 'unsupported' };
}
