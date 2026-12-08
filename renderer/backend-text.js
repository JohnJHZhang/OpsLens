/**
 * 后端文案的多语言映射。
 *
 * 为什么不直接改 cleaner.js 返回 i18n key：
 *   后端扫描器里的 reason 是写死在各个分支里的自然语言句子（近 100 处），
 *   而且有些是动态拼接的（"其他，删除后需重新下载（6 个文件）"）。
 *   把它们全改成 key 既容易漏，又会让后端代码变难读。
 *
 * 所以在前端加一层「中文原文 → 译文」的映射：
 *   - 命中则替换
 *   - 未命中则原样显示（中文原文），不会出现空白
 *   - 支持带数字的模板（用 {n} 占位）
 *
 * 新增扫描器文案时，只需在这里补一行，不用碰后端。
 */
(function (global) {
  'use strict';

  // 精确匹配的整句
  const EXACT = {
    '应用日志，通常可安全删除': {
      'zh-TW': '應用日誌，通常可安全刪除',
      en: 'Application logs, usually safe to delete',
      ko: '애플리케이션 로그, 일반적으로 안전하게 삭제 가능',
      ja: 'アプリケーションログ。通常は安全に削除できます'
    },
    '应用缓存目录，删除后应用会重建（部分应用首次启动变慢）': {
      'zh-TW': '應用快取目錄，刪除後應用會重建（部分應用首次啟動變慢）',
      en: 'App cache. The app rebuilds it; first launch may be slower.',
      ko: '앱 캐시입니다. 앱이 다시 생성하며, 일부 앱은 첫 실행이 느려질 수 있습니다.',
      ja: 'アプリのキャッシュ。削除後は再生成されますが、初回起動が遅くなることがあります。'
    },
    '系统临时目录，正在使用的文件会自动跳过': {
      'zh-TW': '系統臨時目錄，正在使用的檔案會自動略過',
      en: 'System temp directory. Files in use are skipped automatically.',
      ko: '시스템 임시 디렉터리입니다. 사용 중인 파일은 자동으로 건너뜁니다.',
      ja: 'システムの一時ディレクトリ。使用中のファイルは自動的にスキップされます。'
    },
    '仅清理缓存与临时记录，保留配置与登录状态': {
      'zh-TW': '僅清理快取與臨時記錄，保留設定與登入狀態',
      en: 'Clears only cache and temp records; settings and sign-in are kept.',
      ko: '캐시와 임시 기록만 정리하며 설정과 로그인 상태는 유지됩니다.',
      ja: 'キャッシュと一時記録のみ削除し、設定とログイン状態は保持します。'
    },
    '清理扩展安装包缓存': {
      'zh-TW': '清理擴充功能安裝包快取',
      en: 'Clear extension installer cache',
      ko: '확장 프로그램 설치 패키지 캐시 정리',
      ja: '拡張機能インストーラのキャッシュを削除'
    },
    '目录名与本机已安装程序不匹配，可能是已卸载程序的残留': {
      'zh-TW': '目錄名與本機已安裝程式不符，可能是已解除安裝程式的殘留',
      en: 'Folder name matches no installed program; likely left by an uninstalled app.',
      ko: '폴더 이름이 설치된 프로그램과 일치하지 않습니다. 제거된 앱의 잔여물일 수 있습니다.',
      ja: 'フォルダ名がインストール済みプログラムと一致しません。削除済みアプリの残骸の可能性があります。'
    },
    '目录名与本机已安装程序不匹配，体积较大，建议确认': {
      'zh-TW': '目錄名與本機已安裝程式不符，體積較大，建議確認',
      en: 'Folder name matches no installed program and it is large — please review.',
      ko: '폴더 이름이 설치된 프로그램과 일치하지 않으며 용량이 큽니다. 확인을 권장합니다.',
      ja: 'フォルダ名がインストール済みプログラムと一致せず、サイズも大きいため確認を推奨します。'
    },
    '目录名与本机已安装程序不匹配，且符合缓存目录特征': {
      'zh-TW': '目錄名與本機已安裝程式不符，且符合快取目錄特徵',
      en: 'Folder name matches no installed program and looks like a cache directory.',
      ko: '폴더 이름이 설치된 프로그램과 일치하지 않으며 캐시 디렉터리 특징이 있습니다.',
      ja: 'フォルダ名がインストール済みプログラムと一致せず、キャッシュディレクトリの特徴があります。'
    },
    '应用数据目录，体积较大，建议先确认归属再删除': {
      'zh-TW': '應用資料目錄，體積較大，建議先確認歸屬再刪除',
      en: 'App data directory. Large — confirm ownership before deleting.',
      ko: '앱 데이터 디렉터리입니다. 용량이 크므로 소유를 확인한 후 삭제하세요.',
      ja: 'アプリデータディレクトリ。サイズが大きいため、所有者を確認してから削除してください。'
    },
    '用户缓存': {
      'zh-TW': '使用者快取', en: 'User cache', ko: '사용자 캐시', ja: 'ユーザーキャッシュ'
    },
    '用户日志': {
      'zh-TW': '使用者日誌', en: 'User logs', ko: '사용자 로그', ja: 'ユーザーログ'
    },
    '临时文件': {
      'zh-TW': '臨時檔案', en: 'Temporary files', ko: '임시 파일', ja: '一時ファイル'
    },
    '应用缓存': {
      'zh-TW': '應用快取', en: 'App cache', ko: '앱 캐시', ja: 'アプリキャッシュ'
    },
    '聊天记录不受影响': {
      'zh-TW': '聊天記錄不受影響', en: 'Chat history is unaffected',
      ko: '채팅 기록은 영향을 받지 않습니다', ja: 'チャット履歴には影響しません'
    },
    '仅提示，不执行删除': {
      'zh-TW': '僅提示，不執行刪除', en: 'Information only, nothing is deleted',
      ko: '안내만 제공하며 삭제하지 않습니다', ja: '案内のみで削除は行いません'
    },
    '该操作需在管理员终端中执行，已给出命令': {
      'zh-TW': '此操作需在管理員終端機中執行，已提供指令',
      en: 'This needs an administrator terminal; the command is provided.',
      ko: '이 작업은 관리자 터미널에서 실행해야 하며 명령이 제공됩니다.',
      ja: 'この操作は管理者ターミナルで実行する必要があります。コマンドを提示します。'
    },
    '已删除，可在回收站恢复': {
      'zh-TW': '已刪除，可在資源回收筒還原', en: 'Deleted; recoverable from Trash',
      ko: '삭제됨, 휴지통에서 복원 가능', ja: '削除しました。ゴミ箱から復元できます'
    }
  };

  /**
   * 前缀/模板匹配：处理后端动态拼接的句子。
   * 按顺序匹配，第一个命中即返回。
   */
  const PATTERNS = [
    {
      // "QQ 缓存。删除后需要的文件会重新下载，聊天记录不受影响"
      re: /^(.+?)\s*缓存。删除后需要的文件会重新下载，聊天记录不受影响$/,
      out: {
        'zh-TW': (m) => `${m} 快取。刪除後需要的檔案會重新下載，聊天記錄不受影響`,
        en: (m) => `${m} cache. Needed files re-download on demand; chat history is unaffected.`,
        ko: (m) => `${m} 캐시입니다. 필요한 파일은 다시 내려받으며 채팅 기록은 영향을 받지 않습니다.`,
        ja: (m) => `${m} のキャッシュ。必要なファイルは再ダウンロードされます。チャット履歴には影響しません。`
      }
    },
    {
      // "飞书缓存与日志。删除后需要的文件会重新下载，聊天记录不受影响"
      re: /^(.+?)缓存与日志。删除后需要的文件会重新下载，聊天记录不受影响$/,
      out: {
        'zh-TW': (m) => `${m} 快取與日誌。刪除後需要的檔案會重新下載，聊天記錄不受影響`,
        en: (m) => `${m} cache and logs. Needed files re-download on demand; chat history is unaffected.`,
        ko: (m) => `${m} 캐시 및 로그입니다. 필요한 파일은 다시 내려받으며 채팅 기록은 영향을 받지 않습니다.`,
        ja: (m) => `${m} のキャッシュとログ。必要なファイルは再ダウンロードされます。チャット履歴には影響しません。`
      }
    },
    {
      // "其他，删除后需重新下载（6 个文件）"
      re: /^其他，删除后需重新下载（(\d+) 个文件）$/,
      out: {
        'zh-TW': (m, n) => `其他，刪除後需重新下載（${n} 個檔案）`,
        en: (m, n) => `Other, re-downloaded after deletion (${n} file(s))`,
        ko: (m, n) => `기타, 삭제 후 다시 내려받음 (${n}개 파일)`,
        ja: (m, n) => `その他、削除後に再ダウンロード（${n} ファイル）`
      }
    },
    {
      // "模型文件，删除后需重新下载"
      re: /^(.+?)，删除后需重新下载$/,
      out: {
        'zh-TW': (m) => `${m}，刪除後需重新下載`,
        en: (m) => `${m}, re-downloaded after deletion`,
        ko: (m) => `${m}, 삭제 후 다시 내려받음`,
        ja: (m) => `${m}、削除後に再ダウンロード`
      }
    },
    {
      // "大小 1.2 GB，建议保留常用模型"
      re: /^大小\s*(.+?)，建议保留常用模型$/,
      out: {
        'zh-TW': (m) => `大小 ${m}，建議保留常用模型`,
        en: (m) => `${m} — keep models you use often`,
        ko: (m) => `${m}, 자주 쓰는 모델은 유지하세요`,
        ja: (m) => `${m}、よく使うモデルは残すことを推奨します`
      }
    }
  ];

  function translate(text, lang) {
    if (!text || lang === 'zh-CN') return text;
    const s = String(text);

    const exact = EXACT[s];
    if (exact) {
      if (exact[lang]) return exact[lang];
      if (exact.en) return exact.en;
    }

    for (const p of PATTERNS) {
      const m = s.match(p.re);
      if (m) {
        const fn = p.out[lang] || p.out.en;
        if (fn) {
          try {
            return fn(...m.slice(1));
          } catch (e) {
            // 占位参数不符时退回原文，不让界面因一条文案崩掉
            return s;
          }
        }
      }
    }

    return s;
  }

  global.BackendText = { translate, EXACT, PATTERNS };
})(window);
