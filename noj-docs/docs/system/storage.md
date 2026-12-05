# 存储与评测包交付体系（Storage）

Neuro OJ 创新地采用了**两层 URI
解耦架构**，将静态资产的"持久化存储归属"与评测任务的"即时下载交付"彻底分离，实现了业务核心与评测机节点在单机直连与多云对象存储环境下的无缝伸缩。

---

## 两层 URI 架构与解耦哲学

```mermaid
flowchart TD
    subgraph CoreLayer["noj-core 业务控制面"]
        DB[("PostgreSQL 数据库<br/>存储 noj-storage://")]
        StorageProvider["StorageProvider 抽象层<br/>(Local / AWS S3 / MinIO)"]
        Agent["HTTP Agent API<br/>任务租约与同源资产下载"]
    end

    subgraph JudgeLayer["noj-judge 评测执行面"]
        Worker["评测机下载器<br/>校验 SHA-256 并解包"]
    end

    Agent --> DB
    Agent --> StorageProvider
    Worker -- "按租约下载" --> Agent
```

### 1. 持久存储层 URI（`noj-storage://`）

记录资产在存储后端的永久落盘位置与内容指纹，写入数据库
`problems.support_package_storage_url` 表字段中。

- **协议语法**：`noj-storage://<provider>/<key>?checksum_sha256=<hex>`
- **存储模式**：
  - **Local
    本地盘**：`noj-storage://local/<base64url>?checksum_sha256=...`（采用基于内容指纹的内容寻址）；
  - **S3 /
    MinIO**：`noj-storage://s3/packages/<problem_id>.zip?checksum_sha256=...`（采用结构化受控路径前缀）。

### 2. 评测分发交付 URI（`noj-download://`）

领取任务时，`noj-core` 为有存储地址的支持包和提交产物提供 `noj-download://agent`
下载地址。Worker 使用节点和租约凭据向同源 Core API 发起请求，Core 从存储后端流式交付。
评测任务负载的序列化上限为 **16 MiB**，资产通过单独的下载请求交付。

---

## 纯净评测包生命周期流转

```mermaid
sequenceDiagram
    autonumber
    actor Setter as 出题人
    participant Core as noj-core
    participant S3 as MinIO / S3
    participant DB as PostgreSQL
    participant Judge as noj-judge

    Setter->>Core: 上传包含题面与配置的原始题目包 zip
    Core->>Core: 校验 ZIP 炸弹防御，提取题面与元数据
    Core->>Core: 剥离 problem.json 与 statement.md，生成纯净评测包
    Core->>S3: 将纯净包存入 packages/<problem_id>.zip
    Core->>DB: 记录持久化 URL: noj-storage://s3/...
    Note over Core,Judge: 发起评测阶段
    Judge->>Core: 长轮询领取评测任务
    Core-->>Judge: 返回租约和 noj-download://agent 地址
    Judge->>Core: 按租约请求支持包
    Core->>S3: 读取纯净包
    Core-->>Judge: 流式返回支持包
    Judge->>Judge: 校验 SHA-256 并解包至 Evaluator 容器 /workspace
```

### 1. 纯净评测包转换

原始题目包含有 `problem.json`（题目配置）与
`statement.md`（题面描述）。在上传入库时，服务端自动剥离这些仅面向前端的元数据，仅保留
`evaluate.py`、测试数据与评分依赖，压缩归一化为**纯净评测包**，杜绝给沙箱传输冗余文件。

### 2. 容量上限与安全限额

- **支持包容量上限**：单道题目的支持包体积上限为 **128
  MiB**（`MAX_SUPPORT_PACKAGE_SIZE`）；
- **专用应用凭据**：生产环境中 `noj-core` **严禁使用 MinIO root
  凭据**，必须使用经过最小特权隔离的专用应用 AccessKey / SecretKey。
