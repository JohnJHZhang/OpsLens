'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('opslens', {
  // 系统快照
  getSnapshot: () => ipcRenderer.invoke('sys:snapshot'),
  getProcesses: (sortBy) => ipcRenderer.invoke('sys:processes', sortBy),
  getConnections: () => ipcRenderer.invoke('sys:connections'),
  getStatic: () => ipcRenderer.invoke('sys:static'),
  startCollector: () => ipcRenderer.invoke('sys:start'),
  stopCollector: () => ipcRenderer.invoke('sys:stop'),

  // 网络探测
  runProbe: () => ipcRenderer.invoke('net:probe'),
  stopProbe: () => ipcRenderer.invoke('net:stop'),
  probeTarget: (payload) => ipcRenderer.invoke('net:target', payload),
  getProbePresets: () => ipcRenderer.invoke('net:presets'),

  // Wi-Fi 射频信息与频谱
  getWifi: () => ipcRenderer.invoke('net:wifi'),
  getSpectrum: (opts) => ipcRenderer.invoke('net:spectrum', opts || {}),
  getLocalInfo: () => ipcRenderer.invoke('net:localInfo'),

  // 系统运行库
  getRuntimes: (force) => ipcRenderer.invoke('sys:runtimes', force),
  diagnoseWifi: () => ipcRenderer.invoke('net:wifiDiagnose'),

  // 检测日志
  getLogs: () => ipcRenderer.invoke('log:list'),
  clearLogs: () => ipcRenderer.invoke('log:clear'),
  exportLogs: () => ipcRenderer.invoke('log:export'),

  // 显示信息与屏幕测试
  getDisplays: () => ipcRenderer.invoke('display:info'),

  // 评估
  evaluate: () => ipcRenderer.invoke('engine:evaluate'),
  getTodos: () => ipcRenderer.invoke('engine:todos'),

  // 动作
  runAction: (actionId) => ipcRenderer.invoke('action:run', actionId),
  listActions: () => ipcRenderer.invoke('action:list'),

  // 报告
  exportPackage: () => ipcRenderer.invoke('report:export'),
  copySummary: () => ipcRenderer.invoke('report:copy'),
  exportPdf: () => ipcRenderer.invoke('report:pdf'),

  // 平台信息（渲染层据此调整标题栏与磁盘识别）
  getPlatform: () => ipcRenderer.invoke('app:platform'),

  /* ---------------- 清理引擎 ---------------- */
  // 每个扫描器独立通道，便于界面上按模块并行触发、单独展示进度
  scanJunk: (opts) => ipcRenderer.invoke('clean:junk', opts || {}),
  scanBigFiles: (opts) => ipcRenderer.invoke('clean:bigFiles', opts || {}),
  scanLeftovers: () => ipcRenderer.invoke('clean:leftovers'),
  scanAiTools: () => ipcRenderer.invoke('clean:aiTools'),
  scanAiModels: () => ipcRenderer.invoke('clean:aiModels'),
  scanSocial: () => ipcRenderer.invoke('clean:social'),
  scanSlimming: () => ipcRenderer.invoke('clean:slimming'),
  scanOldDrivers: () => ipcRenderer.invoke('clean:drivers'),
  scanRegistry: () => ipcRenderer.invoke('clean:registry'),
  scanRuntimes: (force) => ipcRenderer.invoke('clean:runtimes', force),
  scanBoost: () => ipcRenderer.invoke('clean:boost'),
  // 执行清理（ids 来自对应扫描结果；dryRun 用于预览）
  cleanItems: (payload) => ipcRenderer.invoke('clean:execute', payload || {}),
  // 扫描进度事件
  onScanProgress: (cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on('clean:progress', h);
    return () => ipcRenderer.removeListener('clean:progress', h);
  },

  /* ---------------- 进程检查器 ---------------- */
  // 全量进程列表，支持按 cpu / mem / energy / pid / name 排序
  listProcesses: (opts) => ipcRenderer.invoke('proc:list', opts || {}),
  // 单进程详情：命令行、父进程链、子进程、打开的文件与端口
  inspectProcess: (pid) => ipcRenderer.invoke('proc:detail', pid),
  // 受控动作：terminate / terminateTree / suspend / resume / priority
  processAction: (payload) => ipcRenderer.invoke('proc:action', payload || {}),

  /* ---------------- 系统扩展（启动项 / 服务 / 存储 / 用户） ---------------- */
  getStartupItems: () => ipcRenderer.invoke('sysx:startup'),
  getServices: () => ipcRenderer.invoke('sysx:services'),
  getStorageDetail: () => ipcRenderer.invoke('sysx:storage'),
  getUsers: () => ipcRenderer.invoke('sysx:users'),
  // 在访达 / 资源管理器中定位文件（仅接受真实存在的路径）
  revealPath: (targetPath) => ipcRenderer.invoke('sysx:reveal', targetPath),

  // 窗口控制
  minimize: () => ipcRenderer.invoke('win:minimize'),
  maximize: () => ipcRenderer.invoke('win:maximize'),
  close: () => ipcRenderer.invoke('win:close'),

  // 事件订阅
  onSnapshot: (cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on('sys:update', h);
    return () => ipcRenderer.removeListener('sys:update', h);
  },
  onProbeProgress: (cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on('net:progress', h);
    return () => ipcRenderer.removeListener('net:progress', h);
  },
  onHistory: (cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on('sys:history', h);
    return () => ipcRenderer.removeListener('sys:history', h);
  }
});
