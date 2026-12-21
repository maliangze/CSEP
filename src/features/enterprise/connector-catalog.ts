import dingtalkLogo from '../../assets/dingtalk.png';
import feishuLogo from '../../assets/feishu.ico';
import wecomLogo from '../../assets/wecom.ico';
import tmeetLogo from '../../assets/tencent-meeting.ico';
import qqMailLogo from '../../assets/qq-mail.ico';
import kdocsLogo from '../../assets/kdocs.png';
import githubLogo from '../../assets/github.png';
import yutongLogo from '../../assets/yutong-logo.png';
import wangdiantongLogo from '../../assets/wangdiantong-logo.png';
import douyinLogo from '../../assets/douyin.svg';
import { WANGDIANTONG_NAME, type ConnectorId } from '../../shared/connectors';

export interface ConnectorDefinition {
  id: ConnectorId;
  name: string;
  category: string;
  description: string;
  logoUrl?: string;
  capabilities: readonly { name: string; description: string }[];
  authorizationAvailable: boolean;
}

export const CONNECTOR_CATALOG: readonly ConnectorDefinition[] = [
  {
    id: 'database', name: '数据库', category: '数据工具', description: '连接 PostgreSQL、MySQL、MariaDB、TimescaleDB、SQLite 或 Oracle',
    authorizationAvailable: true,
    capabilities: [
      { name: '结构查询', description: '查看数据库、表及字段结构。' },
      { name: '只读查询', description: '查询数据库中的记录。' },
      { name: 'SQL 写入', description: '关闭只读模式后，写入语句需逐次确认。' },
    ],
  },
  {
    id: 'wangdiantong', name: WANGDIANTONG_NAME, category: '电商 ERP',
    description: '旗舰版 OpenAPI，支持电商业务查询、报表与单据操作。', authorizationAvailable: true,
    logoUrl: wangdiantongLogo,
    capabilities: [
      { name: '业务查询', description: '查询货品、分仓库存、订单、发货、采购、调拨和售后。' },
      { name: '报表与定时任务', description: '生成库存预警、发货日报和 Excel 明细。' },
      { name: '单据操作', description: '创建采购、采购入库和调拨单，维护订单备注。' },
    ],
  },
  {
    id: 'yutong', name: '宇彤云 OS', category: '企业管理',
    description: '只读查询当前员工有权访问的部门', authorizationAvailable: true,
    logoUrl: yutongLogo,
    capabilities: [{ name: '部门查询', description: '查看部门列表，或按部门名称关键词筛选。' }],
  },
  {
    id: 'cad-toolbox', name: 'CAD 建模工具箱', category: 'CAD',
    description: '在本机生成三维模型和工程图，在对话中查看 STEP 模型。',
    authorizationAvailable: true,
    capabilities: [
      { name: '脚本建模与出图', description: '用 uvx 在本机运行 build123d，生成 STEP 模型和工程图 PDF。' },
      { name: '模型预览', description: '在对话成果中旋转、缩放 STEP 模型。' },
    ],
  },
  {
    id: 'douyin', name: '抖音', category: '内容创作', description: '个人作品、收藏与公开视频文本研究',
    logoUrl: douyinLogo, authorizationAvailable: true,
    capabilities: [
      { name: '我的作品', description: '查询当前用户已发布的作品列表。' },
      { name: '我的收藏', description: '查询当前用户收藏的作品，整理个人选题。' },
      { name: '作品文本', description: '读取当前授权可访问作品的文本内容。' },
      { name: '公开内容研究', description: '按作品 ID 读取可用文本，辅助脚本与选题分析。' },
    ],
  },
  {
    id: 'github', name: 'GitHub', category: '研发协作', description: '仓库、代码、Issue 与 Pull Request',
    logoUrl: githubLogo, authorizationAvailable: true,
    capabilities: [
      { name: '仓库与代码', description: '搜索有权访问的仓库和代码，读取文件与目录。' },
      { name: '分支与提交', description: '查看分支、提交记录和提交详情。' },
      { name: 'Issue 协作', description: '搜索和阅读 Issue；启用写入后可创建、更新和评论。' },
      { name: 'Pull Request', description: '查询 PR 详情、差异与评审；启用写入后可创建 PR。' },
    ],
  },
  {
    id: 'kdocs', name: '金山文档', category: '云文档', description: '云文档检索、编辑与表格读写',
    logoUrl: kdocsLogo, authorizationAvailable: true,
    capabilities: [
      { name: '文档搜索与阅读', description: '搜索和浏览云文档，读取有权访问的文档正文。' },
      { name: '文档创建与编辑', description: '新建文档，向智能文档追加、插入或替换内容。' },
      { name: '文件整理', description: '查询文件信息与链接，重命名、移动和复制文件。' },
      { name: '表格读写', description: '查询工作表，读取选区并更新单元格值或公式。' },
    ],
  },
  {
    id: 'mail-assistant', name: '邮件助手', category: '电子邮件', description: '连接 QQ、163、126、Gmail、iCloud 和其他 IMAP/SMTP 邮箱',
    authorizationAvailable: true,
    capabilities: [
      { name: '邮件检索', description: '在邮箱文件夹中按关键词搜索邮件或筛选未读邮件。' },
      { name: '正文阅读', description: '读取邮件正文和附件信息。' },
      { name: '发送与回复', description: '在对话中确认后发送或回复纯文本邮件。' },
    ],
  },
  {
    id: 'qqmail', name: 'QQ 邮箱', category: '电子邮件', description: '邮件检索、阅读与收发',
    logoUrl: qqMailLogo, authorizationAvailable: true,
    capabilities: [
      { name: '邮件检索', description: '按关键词和未读状态分页查询邮件。' },
      { name: '正文阅读', description: '读取邮件正文及附件名称、大小等信息。' },
      { name: '发送与回复', description: '使用已连接的邮箱发送和回复文本邮件。' },
      { name: '文件夹查询', description: '查看邮箱文件夹与分类。' },
    ],
  },
  {
    id: 'tmeet', name: '腾讯会议', category: '视频会议', description: '会议安排、录制与智能纪要',
    logoUrl: tmeetLogo, authorizationAvailable: true,
    capabilities: [
      { name: '会议查询', description: '查询和搜索当前账号可访问的会议。' },
      { name: '会议安排', description: '创建、修改和取消普通预约会议。' },
      { name: '录制查询', description: '搜索已生成且有权访问的会议录制。' },
      { name: '纪要与转写', description: '读取录制对应的智能纪要和转写内容。' },
    ],
  },
  {
    id: 'wecom', name: '企业微信', category: '协同办公', description: '机器人双向会话与企业办公',
    logoUrl: wecomLogo, authorizationAvailable: true,
    capabilities: [
      { name: '会话与消息查询', description: '查询本次授权可访问的会话和消息，开放范围以企业策略为准。' },
      { name: '机器人会话', description: '使用同一机器人的长连接接收及回复消息。' },
      { name: '文档与表格', description: '搜索、读取、创建及编辑授权范围内的在线文档和表格。' },
      { name: '邮件、日程与会议', description: '操作授权范围内的邮件、日程、会议、待办及微盘。' },
    ],
  },
  {
    id: 'feishu', name: '飞书', category: '协同办公', description: '文档、多维表格与团队协作',
    logoUrl: feishuLogo, authorizationAvailable: true,
    capabilities: [
      { name: '文档与知识库', description: '搜索、读取和编辑文档，管理云空间与知识库。' },
      { name: '消息与群聊', description: '搜索和查询消息、管理群聊，按指令发送消息。' },
      { name: '日历与任务', description: '查询日程、安排会议，创建和管理任务。' },
      { name: '多维表格与电子表格', description: '读写记录与单元格，管理数据表、字段和视图。' },
      { name: '云盘与演示文稿', description: '上传、下载和管理文件，读取和编辑演示文稿。' },
      { name: '审批与考勤', description: '查询和处理账号有权访问的审批与考勤业务。' },
      { name: '通讯录与邮箱', description: '查找人员，检索和处理个人邮件。' },
      { name: '会议与 OKR', description: '查询会议与纪要，管理目标及关键结果。' },
    ],
  },
  {
    id: 'dingtalk',
    name: '钉钉',
    category: '协同办公',
    description: '文档、沟通与协同办公',
    logoUrl: dingtalkLogo,
    authorizationAvailable: true,
    capabilities: [
      { name: '文档与知识库', description: '搜索、读取、编辑文档，管理知识库与文档空间。' },
      { name: '群聊与消息', description: '查询会话和消息、管理群聊，按指令发送消息。' },
      { name: '日历与待办', description: '查询和安排日程、会议室，创建和管理待办。' },
      { name: 'OA 审批', description: '查询、发起和处理账号有权操作的审批。' },
      { name: '钉盘', description: '查找、上传、下载和管理文件与文件夹。' },
      { name: 'AI 表格与电子表格', description: '查询和更新记录、字段与单元格，管理表格。' },
      { name: '通讯录与邮箱', description: '查询人员和部门，检索、收取和发送邮件。' },
      { name: '听记与更多业务', description: '访问 AI 听记、考勤、日志、目标管理等已获授权的业务。' },
    ],
  },
];
