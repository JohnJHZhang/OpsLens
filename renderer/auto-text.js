/**
 * 动态文本自动翻译层
 *
 * 问题：
 *   界面里大量文案是运行时拼出来的，例如
 *     `已用 ${used} GB`、`[L1 网卡链路] 正常 — 速率 ${rate} Mbps`
 *   这些字符串既不在 HTML 里，也不在静态词典里，改 setLang 时也拿不到。
 *   若逐条硬编码，会有上百条模板，而且以后每加一个指标就要再补一次。
 *
 * 方案：
 *   1. 短语表：把「已用」「剩余」「时延」「正常」这类词素做成词典，
 *      翻译时按「可替换片段」切分文本，只翻译其中的中文词素，数字/单位原样保留。
 *   2. MutationObserver：监视 DOM 文本变化，新出现的文本节点自动走一遍短语翻译。
 *      这样 app.js / clean.js 里所有动态渲染都不必改成 t() 调用。
 *   3. 原始中文记在 WeakMap 里，切语言时从原文重新翻译，避免二次翻译失真。
 *
 * 边界：
 *   - 只处理中文文本；无中文直接跳过，性能开销可忽略
 *   - 用户数据（路径、SSID、主机名、进程名）不在短语表里，因此不会被误翻
 *   - 短语按长度降序匹配，避免「已用」被「用」抢先命中
 */
(function (global) {
  'use strict';

  /* ---------------- 短语表 ---------------- */
  // 键：中文词素；值：[zh-TW, en, ko, ja]
  const PHRASES = {
    // 常用名词
    '网卡链路': ['網卡鏈路', 'NIC link', 'NIC 링크', 'NIC リンク'],
    '网关内网': ['閘道內網', 'Gateway', '게이트웨이', 'ゲートウェイ'],
    '出口公网': ['出口公網', 'Egress', '출구', '出口'],
    '域名解析': ['網域解析', 'DNS', 'DNS 확인', 'DNS 解決'],
    '目标服务': ['目標服務', 'Target service', '대상 서비스', '対象サービス'],
    '链路质量': ['鏈路品質', 'Link quality', '링크 품질', 'リンク品質'],
    '网络接口': ['網路介面', 'Interface', '네트워크 인터페이스', 'ネットワークインターフェース'],
    '默认网关': ['預設閘道', 'Default gateway', '기본 게이트웨이', 'デフォルトゲートウェイ'],
    '内网出口': ['內網出口', 'Egress', '출구', '出口'],
    '静态配置': ['靜態設定', 'Static config', '정적 설정', '静的設定'],
    '无线网络': ['無線網路', 'Wireless network', '무선 네트워크', '無線ネットワーク'],
    '无线协商速率': ['無線協商速率', 'Negotiated rate', '무선 협상 속도', '無線ネゴシエート速度'],
    '无线质量': ['無線品質', 'Wireless quality', '무선 품질', '無線品質'],
    '网盘服务': ['網盤服務', 'Cloud storage', '클라우드 스토리지', 'クラウドストレージ'],
    '网关时延': ['閘道延遲', 'Gateway latency', '게이트웨이 지연', 'ゲートウェイ遅延'],
    '平均时延': ['平均延遲', 'Avg latency', '평균 지연', '平均遅延'],
    '平均解析时延': ['平均解析延遲', 'Avg DNS latency', '평균 DNS 지연', '平均 DNS 遅延'],
    '采样次数': ['取樣次數', 'Samples', '샘플 수', 'サンプル数'],
    '缓存结果': ['快取結果', 'Cached', '캐시됨', 'キャッシュ済み'],
    '核心数': ['核心數', 'Cores', '코어 수', 'コア数'],
    '操作系统': ['作業系統', 'OS', '운영체제', 'OS'],
    '主机名': ['主機名稱', 'Hostname', '호스트 이름', 'ホスト名'],
    '推断值': ['推斷值', 'Estimated', '추정값', '推定値'],
    '实测': ['實測', 'Measured', '실측', '実測'],
    '适配器': ['介面卡', 'Adapter', '어댑터', 'アダプタ'],
    '协商速率': ['協商速率', 'Negotiated rate', '협상 속도', 'ネゴシエート速度'],
    '链路速率': ['鏈路速率', 'Link rate', '링크 속도', 'リンク速度'],
    '累计接收': ['累計接收', 'Total received', '누적 수신', '累計受信'],
    '累计发送': ['累計發送', 'Total sent', '누적 송신', '累計送信'],
    '信道干扰': ['通道干擾', 'Channel interference', '채널 간섭', 'チャネル干渉'],
    '信道利用率': ['通道使用率', 'Channel utilisation', '채널 사용률', 'チャネル使用率'],
    '信道宽度': ['通道寬度', 'Channel width', '채널 폭', 'チャネル幅'],
    '底噪基准': ['底噪基準', 'Noise floor', '잡음 기준', 'ノイズフロア'],
    '安全类型': ['安全類型', 'Security', '보안 유형', 'セキュリティ'],
    '加密方式': ['加密方式', 'Encryption', '암호화', '暗号化'],
    '同频可见': ['同頻可見', 'Same-channel', '동일 채널', '同一チャネル'],
    '周边 AP': ['周邊 AP', 'Nearby APs', '주변 AP', '周辺 AP'],
    '本机地址': ['本機位址', 'Local address', '로컬 주소', 'ローカルアドレス'],
    '本机 IP': ['本機 IP', 'Local IP', '로컬 IP', 'ローカル IP'],
    '解析一致': ['解析一致', 'DNS consistent', 'DNS 일치', 'DNS 一致'],
    '安全已启用': ['安全已啟用', 'Security enabled', '보안 사용 중', 'セキュリティ有効'],
    '搜索引擎': ['搜尋引擎', 'Search', '검색', '検索'],
    '视频会议': ['視訊會議', 'Video conferencing', '화상 회의', 'ビデオ会議'],
    '代码托管': ['程式碼託管', 'Code hosting', '코드 호스팅', 'コードホスティング'],
    '物理尺寸': ['實體尺寸', 'Physical size', '물리 크기', '物理サイズ'],
    '像素密度': ['像素密度', 'Pixel density', '픽셀 밀도', 'ピクセル密度'],
    '当前分辨率': ['目前解析度', 'Resolution', '현재 해상도', '現在の解像度'],
    '刷新率': ['刷新率', 'Refresh rate', '주사율', 'リフレッシュレート'],
    '主显示器': ['主螢幕', 'Primary display', '주 디스플레이', 'メインディスプレイ'],
    'MAC 地址': ['MAC 位址', 'MAC address', 'MAC 주소', 'MAC アドレス'],
    'IPv4 地址': ['IPv4 位址', 'IPv4 address', 'IPv4 주소', 'IPv4 アドレス'],
    'DNS 服务器': ['DNS 伺服器', 'DNS server', 'DNS 서버', 'DNS サーバー'],
    'AP 物理地址': ['AP 實體位址', 'AP MAC', 'AP 물리 주소', 'AP 物理アドレス'],
    '频段 (Band)': ['頻段 (Band)', 'Band', '대역 (Band)', 'バンド (Band)'],
    '最小值 / 最大值': ['最小值 / 最大值', 'Min / Max', '최소 / 최대', '最小 / 最大'],
    '首字节': ['首位元組', 'TTFB', '첫 바이트', 'TTFB'],
    '丢包率': ['丟包率', 'Packet loss', '패킷 손실률', 'パケット損失率'],
    '无线网卡': ['無線網卡', 'Wireless NIC', '무선 NIC', '無線 NIC'],

    // 常用动词/状态
    '正常': ['正常', 'OK', '정상', '正常'],
    '异常': ['異常', 'Error', '이상', '異常'],
    '优秀': ['優秀', 'Excellent', '우수', '優秀'],
    '良好': ['良好', 'Good', '양호', '良好'],
    '一般': ['一般', 'Fair', '보통', '普通'],
    '较差': ['較差', 'Poor', '나쁨', '不良'],
    '很强': ['很強', 'Very strong', '매우 강함', '非常に強い'],
    '较强': ['較強', 'Strong', '강함', '強い'],
    '中等': ['中等', 'Medium', '중간', '中程度'],
    '较弱': ['較弱', 'Weak', '약함', '弱い'],
    '已连接': ['已連線', 'Connected', '연결됨', '接続済み'],
    '未连接': ['未連線', 'Disconnected', '연결 안 됨', '未接続'],
    '已安装': ['已安裝', 'Installed', '설치됨', 'インストール済み'],
    '未安装': ['未安裝', 'Not installed', '미설치', '未インストール'],
    '已运行': ['已執行', 'Uptime', '가동 시간', '稼働時間'],
    '已用': ['已用', 'Used', '사용', '使用'],
    '可用': ['可用', 'Free', '여유', '空き'],
    '剩余': ['剩餘', 'Left', '남음', '残り'],
    '占用': ['佔用', 'Usage', '점유', '使用'],
    '可达': ['可達', 'Reachable', '도달 가능', '到達可能'],
    '不可达': ['不可達', 'Unreachable', '도달 불가', '到達不可'],
    '未发现异常': ['未發現異常', 'No anomalies', '이상 없음', '異常なし'],
    '未发现需要处理的问题': ['未發現需要處理的問題', 'Nothing needs attention', '처리할 문제가 없습니다', '対応が必要な問題はありません'],
    '未发现明显问题': ['未發現明顯問題', 'No obvious problems', '뚜렷한 문제 없음', '明らかな問題はありません'],
    '未发现网络异常': ['未發現網路異常', 'No network anomalies', '네트워크 이상 없음', 'ネットワーク異常なし'],
    '各项指标均在正常范围': ['各項指標均在正常範圍', 'All metrics within normal range', '모든 지표가 정상 범위입니다', 'すべての指標が正常範囲内です'],
    '当前没有需要处理的问题': ['目前沒有需要處理的問題', 'Nothing to address right now', '지금 처리할 문제가 없습니다', '現在対応が必要な問題はありません'],
    '暂无需处理': ['暫無需處理', 'Nothing to do', '처리할 항목 없음', '対応不要'],
    '暂无数据': ['暫無資料', 'No data', '데이터 없음', 'データなし'],
    '暂无待处理': ['暫無待處理', 'Nothing pending', '대기 중인 항목 없음', '保留中の項目なし'],
    '未扫描到该频段的 AP': ['未掃描到該頻段的 AP', 'No APs found in this band', '이 대역에서 AP를 찾지 못했습니다', 'この帯域に AP は見つかりません'],
    '未扫描到 WiFi 信号': ['未掃描到 WiFi 訊號', 'No WiFi signals found', 'WiFi 신호를 찾지 못했습니다', 'WiFi 電波が見つかりません'],
    '仅在 Windows 上检测': ['僅在 Windows 上偵測', 'Windows only', 'Windows에서만 확인', 'Windows のみで検出'],
    '开始六层网络诊断': ['開始六層網路診斷', 'Starting six-layer diagnostic', '6계층 네트워크 진단 시작', '6 層ネットワーク診断を開始'],
    '诊断中': ['診斷中', 'Diagnosing', '진단 중', '診断中'],
    '诊断包': ['診斷包', 'diagnostic package', '진단 패키지', '診断パッケージ'],
    '正在探测': ['正在偵測', 'Probing', '탐색 중', '検出中'],
    '网卡': ['網路卡', 'NIC', '네트워크 카드', 'ネットワークカード'],
    '综合': ['綜合', 'Overall', '종합', '総合'],
    '芯片': ['晶片', 'chip', '칩', 'チップ'],
    '未开放': ['未開放', 'does not expose', '미제공', '未公開'],
    '接口': ['介面', 'interface', '인터페이스', 'インターフェース'],
    '诊断完成': ['診斷完成', 'Diagnostic complete', '진단 완료', '診断完了'],
    '耗时': ['耗時', 'took', '소요', '所要'],
    '健康度': ['健康度', 'Health', '건강도', 'ヘルス'],
    '结论': ['結論', 'Conclusion', '결론', '結論'],
    '归因': ['歸因', 'Cause', '원인', '原因'],
    '优化空间': ['優化空間', 'Room to improve', '개선 여지', '改善余地'],
    '无需处理': ['無需處理', 'No action needed', '조치 불필요', '対応不要'],
    '可定期自检以及早发现劣化趋势': ['可定期自檢以及早發現劣化趨勢', 'Self-check regularly to catch degradation early', '정기 점검으로 성능 저하를 조기에 발견하세요', '定期的に自己診断して劣化を早期に発見しましょう'],
    '本机': ['本機', 'Local', '로컬', 'ローカル'],
    '内网': ['內網', 'LAN', '내부망', 'イントラネット'],
    '出口': ['出口', 'Egress', '출구', '出口'],
    '目标': ['目標', 'Target', '대상', '対象'],
    '均正常': ['均正常', 'all normal', '모두 정상', 'すべて正常'],
    '六层探测全部通过': ['六層偵測全部通過', 'All six layers passed', '6계층 진단 모두 통과', '6 層診断すべて合格'],
    '网关': ['閘道', 'Gateway', '게이트웨이', 'ゲートウェイ'],
    '时延': ['延遲', 'Latency', '지연', '遅延'],
    '抖动': ['抖動', 'Jitter', '지터', 'ジッタ'],
    '丢包': ['丟包', 'Packet loss', '패킷 손실', 'パケット損失'],
    '速率': ['速率', 'Rate', '속도', '速度'],
    '信号': ['訊號', 'Signal', '신호', '電波'],
    '信噪比': ['訊噪比', 'SNR', 'SNR', 'SNR'],
    '信道': ['通道', 'Channel', '채널', 'チャネル'],
    '频段': ['頻段', 'Band', '대역', 'バンド'],
    '无线': ['無線', 'Wireless', '무선', '無線'],
    '有线': ['有線', 'Wired', '유선', '有線'],
    '协议': ['協定', 'Protocol', '프로토콜', 'プロトコル'],
    '一致': ['一致', 'Consistent', '일치', '一致'],
    '节点': ['節點', 'Node', '노드', 'ノード'],
    '地址': ['位址', 'Address', '주소', 'アドレス'],
    '服务': ['服務', 'Service', '서비스', 'サービス'],
    '握手': ['握手', 'Handshake', '핸드셰이크', 'ハンドシェイク'],
    '信息': ['資訊', 'Info', '정보', '情報'],
    '强度': ['強度', 'Strength', '강도', '強度'],
    '设备': ['裝置', 'Device', '기기', 'デバイス'],
    '网络': ['網路', 'Network', '네트워크', 'ネットワーク'],
    '端口': ['連接埠', 'Port', '포트', 'ポート'],
    '进程': ['處理程序', 'Process', '프로세스', 'プロセス'],
    '屏幕': ['螢幕', 'Screen', '화면', '画面'],
    '噪音': ['雜訊', 'Noise', '노이즈', 'ノイズ'],
    '指标': ['指標', 'metrics', '지표', '指標'],
    '现象': ['現象', 'Symptom', '증상', '現象'],
    '建议': ['建議', 'Recommendation', '권장 사항', '推奨'],
    '点击': ['點擊', 'Click', '클릭', 'クリック'],
    '扫描': ['掃描', 'Scan', '스캔', 'スキャン'],
    '尚未': ['尚未', 'Not yet', '아직', '未'],
    '开始': ['開始', 'Start', '시작', '開始'],
    '加载': ['載入', 'Load', '불러오기', '読み込み'],
    '退出': ['退出', 'exit', '나가기', '終了'],
    '实时': ['即時', 'Live', '실시간', 'リアルタイム'],
    '周边': ['周邊', 'nearby', '주변', '周辺'],
    '全屏': ['全螢幕', 'Fullscreen', ' 전체 화면', '全画面'],
    '折叠': ['折疊', 'collapsed', '접기', '省略'],
    '活跃': ['活躍', 'active', '활성', 'アクティブ'],
    '监听': ['監聽', 'listening', '수신 대기', '待ち受け'],
    '参数': ['參數', 'Parameters', '매개변수', 'パラメータ'],
    '质量': ['品質', 'quality', '품질', '品質'],
    '识别到的': ['偵測到的', 'Detected', '감지된', '検出された'],
    '六层网络探测全部通过': ['六層網路偵測全部通過', 'All six network layers passed', '6계층 네트워크 진단 모두 통과', '6 層ネットワーク診断すべて合格'],
    '默认折叠，点击「加载」查看监听端口与活跃连接': [
      '預設折疊，點擊「載入」查看監聽連接埠與活躍連線',
      'Collapsed by default. Click "Load" to view listening ports and active connections.',
      '기본적으로 접혀 있습니다. "불러오기"를 눌러 수신 포트와 활성 연결을 확인하세요.',
      '既定では折りたたまれています。「読み込み」を押すと待ち受けポートとアクティブな接続を表示します。'
    ],
    '全屏显示测试图，按 Esc 退出': [
      '全螢幕顯示測試圖，按 Esc 退出',
      'Fullscreen test pattern. Press Esc to exit.',
      '전체 화면 테스트 이미지입니다. Esc를 눌러 종료하세요.',
      '全画面のテストパターンです。Esc で終了します。'
    ],
    '参数与屏幕质量测试': ['參數與螢幕品質測試', 'Parameters and screen quality test', '매개변수 및 화면 품질 테스트', 'パラメータと画面品質のテスト'],

    /* ---- 整句短语：拆词会颠倒语序，必须整体命中 ---- */
    '一键全面诊断': ['一鍵全面診斷', 'Run full diagnostic', '전체 진단 실행', '総合診断を実行'],
    '网络分层状态': ['網路分層狀態', 'Network layer status', '네트워크 계층 상태', 'ネットワーク層の状態'],
    '逐跳探测': ['逐跳偵測', 'Hop-by-hop probe', '홉별 탐색', 'ホップ単位の検出'],
    '点击任一层查看依据': ['點擊任一層查看依據', 'Click a layer to see the evidence', '계층을 클릭하면 근거를 볼 수 있습니다', 'レイヤをクリックで根拠を表示'],
    '全部扫描': ['全部掃描', 'Scan all', '전체 스캔', 'すべてスキャン'],
    '快速扫描': ['快速掃描', 'Quick scan', '빠른 스캔', 'クイックスキャン'],
    '深度扫描': ['深度掃描', 'Deep scan', '정밀 스캔', '詳細スキャン'],
    '重新扫描': ['重新掃描', 'Rescan', '다시 스캔', '再スキャン'],
    '网络行为': ['網路行為', 'Network activity', '네트워크 동작', 'ネットワーク動作'],
    '界面文字': ['介面文字', 'Interface text', '인터페이스 텍스트', '画面の文字'],
    '扫描阶段': ['掃描階段', 'scan stages', '스캔 단계', 'スキャン段階'],
    '后端标签': ['後端標籤', 'backend labels', '백엔드 라벨', 'バックエンドのラベル'],
    '统一切换': ['統一切換', 'switch together', '함께 전환', 'まとめて切り替え'],
    '选择背景图片': ['選擇背景圖片', 'Choose a background image', '배경 이미지 선택', '背景画像を選択'],
    '逐项确认': ['逐項確認', 'confirm item by item', '항목별로 확인', '項目ごとに確認'],
    '本身不会删除任何文件': ['本身不會刪除任何檔案', 'never deletes any file by itself', '자체적으로 파일을 삭제하지 않습니다', '単体ではファイルを削除しません'],
    '系统运行状态检测': ['系統執行狀態偵測', 'system health check', '시스템 상태 점검', 'システム稼働状態の検査'],
    '六层递进网络探测': ['六層遞進網路偵測', 'six-layer progressive network probing', '6계층 점진 네트워크 탐색', '6 層の段階的なネットワーク検出'],
    '浏览记录': ['瀏覽紀錄', 'browsing history', '방문 기록', '閲覧履歴'],
    '文件内容': ['檔案內容', 'file contents', '파일 내용', 'ファイル内容'],
    '键盘输入': ['鍵盤輸入', 'keystrokes', '키보드 입력', 'キー入力'],
    '屏幕内容': ['螢幕內容', 'screen contents', '화면 내용', '画面内容'],
    '内容': ['內容', 'content', '내용', '内容'],
    '发送速率': ['傳送速率', 'Send rate', '전송 속도', '送信速度'],
    '接收速率': ['接收速率', 'Receive rate', '수신 속도', '受信速度'],
    '刚刚检测': ['剛剛偵測', 'Checked just now', '방금 확인', 'たった今検出'],
    '正在': ['正在', '', '진행 중', '実行中'],
    '探测': ['偵測', 'probe', '탐색', '検出'],
    '重新': ['重新', 'Re-', '다시', '再'],
    '重新检测': ['重新檢測', 'Re-check', '다시 확인', '再検出'],
    '系统': ['系統', 'System', '시스템', 'システム'],
    '系统盘': ['系統碟', 'System disk', '시스템 디스크', 'システムディスク'],
    '系统瘦身': ['系統瘦身', 'System slimming', '시스템 다이어트', 'システムスリム化'],
    '系统运行库': ['系統執行階段', 'System runtimes', '시스템 런타임', 'システムランタイム'],
    '运行库': ['執行階段', 'runtime', '런타임', 'ランタイム'],
    '瘦身': ['瘦身', 'slimming', '다이어트', 'スリム化'],
    '只读，不修改任何系统状态': [
      '唯讀，不修改任何系統狀態',
      'Read-only. No system state is modified.',
      '읽기 전용이며 시스템 상태를 변경하지 않습니다.',
      '読み取り専用で、システム状態は一切変更しません。'
    ],

    /* ---- 含「与」的并列短语：单字替换会误伤「参与」等词，只能整句处理 ---- */
    '数据与隐私': ['資料與隱私', 'data and privacy', '데이터 및 개인정보', 'データとプライバシー'],
    '探测频率、数据与隐私': ['偵測頻率、資料與隱私', 'probe frequency, data and privacy', '탐색 주기, 데이터 및 개인정보', '検出頻度・データ・プライバシー'],
    '界面文字、扫描阶段与后端标签统一切换': [
      '介面文字、掃描階段與後端標籤統一切換',
      'Interface text, scan stages and backend labels switch together',
      '인터페이스 텍스트, 스캔 단계, 백엔드 라벨이 함께 전환됩니다',
      '画面の文字・スキャン段階・バックエンドのラベルがまとめて切り替わります'
    ],
    '端口与连接': ['連接埠與連線', 'Ports and connections', '포트 및 연결', 'ポートと接続'],
    '文件内容与路径': ['檔案內容與路徑', 'file contents and paths', '파일 내용 및 경로', 'ファイル内容とパス'],
    '浏览记录与屏幕内容': ['瀏覽紀錄與螢幕內容', 'browsing history and screen contents', '방문 기록 및 화면 내용', '閲覧履歴と画面内容'],
    '六层探测结果': ['六層偵測結果', 'six-layer probe results', '6계층 탐색 결과', '6 層の検出結果'],
    '正在扫描…': ['正在掃描…', 'Scanning…', '스캔 중…', 'スキャン中…'],
    '正在扫描周边无线网络…': ['正在掃描周邊無線網路…', 'Scanning nearby wireless networks…', '주변 무선 네트워크를 스캔하는 중…', '周辺の無線ネットワークをスキャン中…'],
    '替换为设备指纹哈希前 8 位': [
      '替換為裝置指紋雜湊前 8 位',
      'replaced with the first 8 chars of the device fingerprint hash',
      '기기 지문 해시 앞 8자리로 대체됩니다',
      'デバイス指紋ハッシュの先頭 8 文字に置き換えます'
    ],
    '扫描后由你逐项确认，扫描本身不会删除任何文件': [
      '掃描後由你逐項確認，掃描本身不會刪除任何檔案',
      'You confirm each item after scanning. Scanning alone never deletes any file.',
      '스캔 후 항목별로 직접 확인합니다. 스캔 자체는 파일을 삭제하지 않습니다.',
      'スキャン後に項目ごとに確認します。スキャン自体はファイルを削除しません。'
    ],
    '个进程运行中': ['個處理程序執行中', 'processes running', '개 프로세스 실행 중', 'プロセス実行中'],
    '个逻辑核': ['個邏輯核', 'logical cores', '개 논리 코어', '論理コア'],
    '高负载': ['高負載', 'busy', '높은 부하', '高負荷'],
    '空闲': ['閒置', 'idle', '유휴', 'アイドル'],
    '个插槽已用': ['個插槽已用', 'slot(s) used', '개 슬롯 사용', 'スロット使用'],
    '个分区': ['個分割區', 'partition(s)', '개 파티션', 'パーティション'],
    '温度': ['溫度', 'Temp', '온도', '温度'],
    '台显示器': ['台螢幕', 'display(s)', '대 디스플레이', '台のディスプレイ'],
    '缩放': ['縮放', 'Scaling', '배율', 'スケーリング'],
    '项业务端口全部可达': ['項業務埠全部可達', 'service ports reachable', '개 서비스 포트 도달 가능', '件のサービスポート到達可能'],
    '项常用运行库未安装': ['項常用執行階段未安裝', 'common runtimes not installed', '개 주요 런타임 미설치', '件の主要ランタイム未インストール'],
    '非必备，按需补装': ['非必備，按需補裝', 'optional, install as needed', '필수 아님, 필요 시 설치', '必須ではなく必要に応じて導入'],

    /* ---- 长句优先：整段说明文字，命中后不再拆词，译文质量最高 ---- */
    '六层递进探测 + 无线射频分析，定位断点与质量瓶颈': [
      '六層遞進偵測 + 無線射頻分析，定位斷點與品質瓶頸',
      'Six-layer progressive probing + RF analysis to locate the break point and quality bottleneck',
      '6계층 점진 탐색 + 무선 RF 분석으로 단절 지점과 품질 병목을 찾습니다',
      '6 層の段階的検出 + 無線 RF 分析で、断点と品質のボトルネックを特定します'
    ],
    '脱敏后的检测数据，可直接发送给 IT 或服务商': [
      '去識別化的偵測資料，可直接傳送給 IT 或服務商',
      'Redacted diagnostic data, ready to send to IT or your provider',
      '익명 처리된 진단 데이터로, IT나 서비스 제공자에게 바로 보낼 수 있습니다',
      '個人情報を除去した診断データです。IT やサービス提供者へそのまま送れます'
    ],
    '仅向预设探测节点发起连通性测试': [
      '僅向預設偵測節點發起連通性測試',
      'Connectivity tests only to preset probe nodes',
      '사전 설정된 탐색 노드로만 연결 테스트를 수행합니다',
      '事前設定された検出ノードにのみ接続テストを行います'
    ],
    '只读采集，数据不出本机。': [
      '唯讀蒐集，資料不離開本機。',
      'Read-only collection. Data never leaves this machine.',
      '읽기 전용 수집이며 데이터는 이 기기를 벗어나지 않습니다.',
      '読み取り専用で収集し、データは本機から出ません。'
    ],
    '所有指标存于本地内存，不上传服务器。': [
      '所有指標存於本機記憶體，不上傳伺服器。',
      'All metrics stay in local memory and are never uploaded.',
      '모든 지표는 로컬 메모리에만 저장되며 서버로 전송되지 않습니다.',
      'すべての指標は本機メモリにのみ保存され、サーバーへ送信されません。'
    ],
    '诊断包需用户主动导出，且导出前已强制脱敏。': [
      '診斷包需使用者主動匯出，且匯出前已強制去識別化。',
      'Diagnostic packages are exported only on demand and are always redacted first.',
      '진단 패키지는 사용자가 직접 내보낼 때만 생성되며, 내보내기 전 익명 처리가 강제됩니다.',
      '診断パッケージはユーザーが明示的に書き出す場合のみ生成され、書き出し前に個人情報が除去されます。'
    ],
    '检测本机已安装的运行库，并提供安装/卸载入口': [
      '偵測本機已安裝的執行階段，並提供安裝/解除安裝入口',
      'Detects installed runtimes and offers install / uninstall entry points',
      '설치된 런타임을 감지하고 설치/제거 진입점을 제공합니다',
      '本機にインストール済みのランタイムを検出し、インストール/アンインストールの導線を提供します'
    ],
    '用于区分「整体网络不通」与「仅某服务不通」': [
      '用於區分「整體網路不通」與「僅某服務不通」',
      'Tells a total outage apart from a single unreachable service',
      '전체 네트워크 장애와 특정 서비스 장애를 구분합니다',
      'ネットワーク全体の不通と、特定サービスのみの不通を切り分けます'
    ],
    '点击「扫描频谱」获取无线质量评估': [
      '點擊「掃描頻譜」取得無線品質評估',
      'Click "Scan spectrum" to assess wireless quality',
      '"스펙트럼 스캔"을 눌러 무선 품질을 평가하세요',
      '「スペクトラムをスキャン」を押すと無線品質を評価します'
    ],
    '整体网络不通': ['整體網路不通', 'total network outage', '전체 네트워크 단절', 'ネットワーク全体が不通'],
    '仅某服务不通': ['僅某服務不通', 'a single service unreachable', '특정 서비스만 도달 불가', '特定サービスのみ不通'],
    '用户名与主机名': ['使用者名稱與主機名稱', 'Username and hostname', '사용자 이름 및 호스트 이름', 'ユーザー名とホスト名'],
    '公网 IP 地址': ['公網 IP 位址', 'Public IP address', '공인 IP 주소', 'グローバル IP アドレス'],
    '仅保留服务分类标签': ['僅保留服務分類標籤', 'Only service category tags are kept', '서비스 분류 태그만 유지됩니다', 'サービスの分類タグのみ保持します'],
    '诊断摘要': ['診斷摘要', 'Diagnostic summary', '진단 요약', '診断サマリー'],
    '各项状态良好': ['各項狀態良好', 'All states good', '모든 상태 양호', 'すべての状態が良好'],
    '导出诊断包（JSON）': ['匯出診斷包（JSON）', 'Export diagnostic package (JSON)', '진단 패키지 내보내기 (JSON)', '診断パッケージを出力 (JSON)'],
    '导出诊断包': ['匯出診斷包', 'Export diagnostic package', '진단 패키지 내보내기', '診断パッケージを出力'],

    /* ---- 高频名词：出现 20 次以上，补齐后覆盖率提升最明显 ---- */
    '连接': ['連線', 'Connection', '연결', '接続'],
    '诊断': ['診斷', 'diagnostic', '진단', '診断'],
    '未知': ['未知', 'unknown', '알 수 없음', '不明'],
    '运行时': ['執行階段', 'runtime', '런타임', 'ランタイム'],
    '显示器': ['螢幕', 'display', '디스플레이', 'ディスプレイ'],
    '射频': ['射頻', 'RF', 'RF', 'RF'],
    '频谱': ['頻譜', 'spectrum', '스펙트럼', 'スペクトラム'],
    '扫描中': ['掃描中', 'Scanning', '스캔 중', 'スキャン中'],
    '待扫描': ['待掃描', 'Pending scan', '스캔 대기', 'スキャン待ち'],
    '测试': ['測試', 'Test', '테스트', 'テスト'],
    '分析': ['分析', 'Analysis', '분석', '分析'],
    '读取': ['讀取', 'Read', '읽기', '読み取り'],
    '获取': ['取得', 'Get', '가져오기', '取得'],
    '评估': ['評估', 'Assessment', '평가', '評価'],
    '发现': ['發現', 'Found', '발견', '検出'],
    '简体中文': ['簡體中文', 'Simplified Chinese', '중국어 간체', '簡体字中国語'],
    '繁體中文': ['繁體中文', 'Traditional Chinese', '중국어 번체', '繁体字中国語'],
    '日本語': ['日本語', 'Japanese', '일본어', '日本語'],
    '阿里云': ['阿里雲', 'Alibaba Cloud', '알리바바 클라우드', 'Alibaba Cloud'],
    '腾讯': ['騰訊', 'Tencent', '텐센트', 'Tencent'],
    '百度': ['百度', 'Baidu', '바이두', 'Baidu'],
    '京东': ['京東', 'JD.com', '징둥', 'JD.com'],
    '个线路节点可达': ['個線路節點可達', 'line nodes reachable', '개 회선 노드 도달 가능', '件の回線ノード到達可能'],
    '最优时延': ['最優延遲', 'best latency', '최적 지연', '最適遅延'],
    '备用': ['備用', 'Backup', '예비', '予備'],
    '掩码': ['遮罩', 'Mask', '넷마스크', 'マスク'],
    '解析正常': ['解析正常', 'DNS OK', 'DNS 정상', 'DNS 正常'],
    '平均': ['平均', 'Avg', '평균', '平均'],
    '底噪': ['底噪', 'Noise floor', '잡음 바닥', 'ノイズフロア'],
    '当前': ['目前', 'Current', '현재', '現在'],
    '已运行': ['已執行', 'Uptime', '가동 시간', '稼働時間'],
    '天': ['天', 'd', '일', '日'],
    '小时': ['小時', 'h', '시간', '時間'],
    '分钟': ['分鐘', 'min', '분', '分'],

    // 首页诊断/结论段
    '无线质量良好': ['無線品質良好', 'Wireless quality is good', '무선 품질 양호', '無線品質は良好です'],
    '本机、内网、出口与目标服务均正常': ['本機、內網、出口與目標服務均正常', 'Local, LAN, egress and target service are all normal', '로컬, 내부망, 출구, 대상 서비스 모두 정상입니다', 'ローカル、イントラネット、出口、対象サービスはすべて正常です'],
    '可定期自检以及早发现劣化趋势': ['可定期自檢以及早發現劣化趨勢', 'Self-check regularly to catch degradation early', '정기 점검으로 성능 저하를 조기에 발견하세요', '定期的に自己診断して劣化を早期に発見しましょう'],

    // 运行库说明
    '编译安装软件时需要': ['編譯安裝軟體時需要', 'Needed to compile and install software', '소프트웨어 컴파일 설치 시 필요', 'ソフトウェアのコンパイルとインストールに必要'],
    '安装开发工具与运行库的主流方式': ['安裝開發工具與執行階段的主流方式', 'The standard way to install dev tools and runtimes', '개발 도구와 런타임을 설치하는 표준 방법', '開発ツールとランタイムを導入する標準的な方法'],
    '上安装开发工具与运行库的主流方式': ['上安裝開發工具與執行階段的主流方式', 'is the standard way to install dev tools and runtimes', '에서 개발 도구와 런타임을 설치하는 표준 방법', 'で開発ツールとランタイムを導入する標準的な方法'],
    '已检测': ['已偵測', 'Detected', '감지됨', '検出'],
    '未检测到': ['未偵測到', 'Not detected', '감지되지 않음', '検出されません'],
    '等': ['等', 'etc.', '등', 'など']
  };

  const LANG_IDX = { 'zh-TW': 0, en: 1, ko: 2, ja: 3 };

  // 按长度降序，保证长词优先（「平均解析时延」先于「平均时延」和「时延」）
  const KEYS = Object.keys(PHRASES).sort((a, b) => b.length - a.length);

  let current = 'zh-CN';

  /**
   * 简体中文专有字形。
   *
   * 判据不能是「含汉字」：日语（診断 / 温度）、繁体（總覽 / 使用者）、韩语（한글混汉字）
   * 都含汉字。若把它们的输出当成中文原文登记进 __i18nSrc，
   * 再切回简体中文就永远还原不回来 —— 这是实际发生过的不可逆污染。
   */
  const SIMPLIFIED_CHARS = new Set(
    ('个这们无扫删确认缓显统网络软库应数选设语图检测质电脑过还时间设备选择读取' +
     '击执务单双发变叠览视讯议资讯标注点热爱独环现产毕疗登记盘着离种积称' +
     '稳穷竞赛节约脏脸致艺节获营虑补装观规订计讨让训讲许论访证评词试话详误' +
     '说请调谈谢贝负贡财责败货贩贪贫购贯贱贴贵贷贸费贺贼赁资赋赌赏赔赖赚赛赞' +
     '赠赢赵赶趋趟车轨转轮轰轻载较辅辆辈辉辐输辖辞辩边达迁运进远违连迟适逊递' +
     '逻遗邮邻郑释里钉针钓钟钢钥钦钩钮钱钳钻铁铃铅铜铝铭银铺链销锁锅锋错键锯' +
     '镇镜长门闪闭问闯闲间闷闸闹闻阀阁阅队阶阳阴阵际陆陈陕险随隐难雾静韦韩页' +
     '顶项顺须顽顾顿预领颇频颗题颜额风飞饥饭饮饰饱饲饶饼馆首驱驳驶驻驾验骑骗' +
     '骤鲁鲜鸟鸡鸣鸭鸿鹅鹰麦黄齐齿龄龙龟').split('')
  );

  /**
   * 是否存在需要处理的汉字。
   *
   * 这里必须是「宽口径」：只要含汉字就尝试翻译。
   * 判断「是否为简体原文」是另一件事（见 __i18nLast 机制），
   * 两者混用会让 `占用 73% · 可用 8.8 GB` 这类不含简体专有字的模板句
   * 被整个跳过，英文界面里一直挂着中文。
   */
  function hasCJK(s) {
    return /[\u4e00-\u9fa5]/.test(s);
  }

  /**
   * 翻译一个可能含数字的混合字符串。
   * 做法：把文本切成「中文片段」与「非中文片段」交替的序列，
   * 中文片段查短语表；查到就替换，查不到就原样保留。
   * 这不是完整的翻译，但足以覆盖「指标名 + 数值 + 单位」这类模板。
   */
  /**
   * 量词收尾。
   * 「10 个逻辑核 · 高负载 0 个 · 空闲 6 个」里的 `个` 是独立中文词素，
   * 但单独收进 PHRASES 会误伤「个人」「这个」等词，只能在数字后面精确处理。
   * 英文把「3 个进程」直接变成「3 processes」，量词删除即可。
   */
  const MEASURE_TAIL = [
    /* zh-TW */ '個',
    /* en    */ '',
    /* ko    */ '개',
    /* ja    */ '個'
  ];

  function fixMeasure(text, lang) {
    if (lang === 'zh-CN' || !text) return text;
    const idx = LANG_IDX[lang];
    if (idx === undefined) return text;
    const rep = MEASURE_TAIL[idx];
    let out = text;

    // 「10 个」→「10」「10 개」「10 個」
    out = out.replace(/(\d)\s*个(?=\s|$|[^\u4e00-\u9fa5])/g, (m, d) => (rep ? `${d} ${rep}` : d));

    // 「10 核」→「10 cores」：核 是 CPU 专用量词，只在数字后成立
    const core = ['核', 'cores', '코어', 'コア'][idx];
    out = out.replace(/(\d)\s*核(?=\s|$|[^\u4e00-\u9fa5])/g, (m, d) => `${d} ${core}`);

    // 「共 32 GB」→ 繁体「共 32 GB」/ 日「計 32 GB」/ 韩「총 32 GB」/ 英「32 GB total」
    if (idx === 1) {
      // 英文的 total 需要后置，必须连数字带单位一起匹配
      out = out.replace(/共\s*([\d.]+\s*(?:GB|MB|TB|KB|B))(\s|$)/g, (m, v, sp) => `${v} total${sp}`);
      out = out.replace(/共\s*(?=[\d.])/g, '');
    } else {
      const totalWord = ['共', '', '총', '計'][idx];
      out = out.replace(/共\s*(?=[\d.])/g, totalWord + ' ');
    }

    // 「5 项」→「5 items」
    const item = ['項', 'items', '개 항목', '項目'][idx];
    out = out.replace(/(\d)\s*项(?=\s|$|[^\u4e00-\u9fa5])/g, (m, d) => `${d} ${item}`);

    // 「（91 分）」→ 评分括注
    const score = ['分', 'pts', '점', '点'][idx];
    out = out.replace(/(\d+)\s*分(?=\s*[）)])/g, (m, d) => `${d} ${score}`);

    return out;
  }

  function translateMixed(text, lang) {
    if (!text || lang === 'zh-CN' || !hasCJK(text)) return text;
    const idx = LANG_IDX[lang];
    if (idx === undefined) return text;

    /**
     * 孤立量词：`<small>个</small>` 这种把量词单独拆成一个节点的写法。
     * 「10 个逻辑核」的「个」在 DOM 里是独立文本节点，靠 fixMeasure 里
     * 「数字 + 个」的正则匹配不到（该节点没有数字），只能整体替换。
     *
     * 英文不能替换成空串：节点会整块消失，布局跟着塌。
     * 用空格的不可见写法不现实，这里统一给 units 一词更稳。
     */
    if (text === '个' || text === '项' || text === '項') {
      return text === '个'
        ? ['個', 'units', '개', '個'][idx]
        : ['項', 'items', '개 항목', '項目'][idx];
    }

    let out = text;
    // 逐词替换：长词优先，替换后加占位避免被短词再次命中
    const marks = [];
    for (const k of KEYS) {
      if (!out.includes(k)) continue;
      const table = PHRASES[k];
      const target = table[idx];
      if (!target) continue;
      const token = '\u0000' + marks.length + '\u0000';
      marks.push(target);
      out = out.split(k).join(token);
    }
    // 还原占位
    out = out.replace(/\u0000(\d+)\u0000/g, (m, i) => marks[Number(i)] || '');
    return fixMeasure(out, lang);
  }

  /**
   * 翻译单个文本节点（保留前后空白）。
   *
   * 原文统一存在 __i18nSrc，与 i18n.js 的静态层共用同一份，不另建 WeakMap——
   * 两份原文记录会互相打架：静态层先翻成日文，AutoText 后看到日文又当成原文记下，
   * 切回简体就永远还原不回来。
   *
   * 「是否被外部改写」的判据是 __i18nLast（上一次由我们写出去的值）：
   *   text === __i18nLast  → 这是我们自己写的译文，原文不变
   *   text !== __i18nLast  → app.js 写入了新数据，新值才是原文
   * 用「含不含简体字」做判据是错的：`占用 73% · 可用 8.8 GB` 一个简体专有字都没有，
   * 会被整块跳过，英文界面里就永远挂着中文。
   */
  function translateNode(node) {
    const raw = node.nodeValue;
    if (!raw) return;

    const text = raw.trim();
    if (!text) return;

    if (node.__i18nSrc === undefined) {
      node.__i18nSrc = text;
    } else if (text !== node.__i18nLast && text !== node.__i18nSrc) {
      // 既不是我们上次写出的值，也不是已记原文 → 外部写入，接管为原文
      node.__i18nSrc = text;
    }

    const src = node.__i18nSrc;
    if (!src) return;

    const lead = raw.match(/^\s*/)[0];
    const tail = raw.match(/\s*$/)[0];

    // 简体中文：还原原文即可，不必查表
    if (current === 'zh-CN') {
      if (text !== src) node.nodeValue = lead + src + tail;
      node.__i18nLast = src;
      return;
    }

    const next = translateMixed(src, current);

    /**
     * 短语表没命中（next 仍是原文），而当前值已经不是原文
     * → 静态词典已给出整句精确译文（`总览` → `Overview`），必须放手，
     * 否则会用未翻译的原文把好译文盖回去。
     */
    if (next === src && text !== src) {
      node.__i18nLast = text;
      return;
    }

    /**
     * 整句已被静态词典收录 → 让给词典。
     *
     * 短语表是「按词素拼接」，遇到 `正在汇总可清理项…` 这种完整句子会翻成
     * `実行中汇总可清理项…`（只换了「正在」，后面全是中文），
     * 而且这个半成品会让 applyStatic 再也匹配不上整句 —— 比不翻更糟。
     */
    const dict = global.I18N;
    if (dict && typeof dict.t === 'function') {
      const viaDict = dict.t(src);
      if (viaDict && viaDict !== src) {
        node.__i18nLast = viaDict;
        if (viaDict !== text) node.nodeValue = lead + viaDict + tail;
        return;
      }
    }

    node.__i18nLast = next;
    if (next !== text) node.nodeValue = lead + next + tail;
  }

  /** 遍历子树里的所有文本节点 */
  function translateTree(root) {
    if (!root) return;
    if (root.nodeType === Node.TEXT_NODE) {
      translateNode(root);
      return;
    }
    if (!root.querySelectorAll) return;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const p = n.parentNode;
        if (!p) return NodeFilter.FILTER_REJECT;
        const tag = p.nodeName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA') return NodeFilter.FILTER_REJECT;
        if (p.closest && p.closest('[data-i18n-ignore]')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const list = [];
    let n;
    while ((n = w.nextNode())) list.push(n);
    for (const node of list) translateNode(node);
  }

  /* ---------------- 观察者 ---------------- */
  let observer = null;

  function startObserver() {
    if (observer || typeof MutationObserver === 'undefined') return;
    observer = new MutationObserver((records) => {
      if (current === 'zh-CN') return;
      for (const r of records) {
        if (r.type === 'characterData') {
          translateNode(r.target);
        } else {
          for (const n of r.addedNodes) {
            if (n.nodeType === Node.TEXT_NODE) translateNode(n);
            else if (n.nodeType === Node.ELEMENT_NODE) translateTree(n);
          }
        }
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  function setLang(lang) {
    current = lang || 'zh-CN';
    // 切语言时整棵文档重译（从 __i18nSrc 记录的原文出发，不会链式失真）
    translateTree(document.body);
  }

  function init() {
    startObserver();
  }

  global.AutoText = { init, setLang, translateTree, translateMixed, PHRASES };
})(window);
