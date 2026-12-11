# 资产来源与烘焙说明

## 题目样本反馈了什么

`fixture.zip` 里的 `release/` 演示了讲解台的基本交互，但存在几处与题目要求冲突的缺陷，本工程逐条修正：

| 样本表现 | 与要求的冲突 | 本工程的修正 |
| --- | --- | --- |
| 首屏直接 `A-detail.mesh`（276 KiB），且把 216 KiB 的 JS + CSS 也放在首屏 | 首圈资源体量远超 256 KiB，首帧慢 | 拆成整机 / 叶轮两段，首屏只取当前泵整机片段（约 40–44 KiB），JS/CSS 也压缩并同域 |
| 启动后立刻预取 `B-detail.mesh` | 另一台泵被完整下载 | 启动与首圈**只加载当前泵**；切换泵时才按需下载 |
| `scene = target` 在 `await` 之后才赋值，先画旧场景再 `await` 数据 | 短暂画出上一台泵的部件 | 步骤/换泵都在片段**全部落盘后整体切换**，步骤、部件名、护罩状态一起更新 |
| 打开护罩只有 0/1/2 三种抽象状态，没有护罩动画与零件身份 | 无法“按顺序打开/合回护罩”、无法核对部件身份 | 独立护罩铰链动画，步骤 0/1/2 与部件名一一对应；剖切泵体让叶轮正反两向都能数清 |
| 部件是画在 2D 画布上的椭圆，不是真模型，叶轮片数不可辨 | “第一圈看清握把/外部特征”“数清实际叶片”不满足 | 原生 WebGL2 实体模型：护罩、握把、螺栓、铭牌、叶轮都真正建模 |
| 没有对网络字节与等待的计量 | 无法记录实收资料/等待 | 内建验收面板 + `window.__pumpTest` 暴露精确字节与阶段时间 |

## 几何与比例

样本网格（`A-overview.mesh` / `A-detail.mesh`）显示这是一台面向观众的盘状泵：外径约 0.12–0.68，按 37 个 10° 角度台阶、13 个半径环生成。运行时几何沿用这套比例（护罩半径约 0.63–0.68、叶轮直径约 0.8、泵体深度约 0.5），但重新建模成实体件，以便：

- 护罩是带握把、螺栓、铭牌的真实门板（铰链在右缘）；
- 叶轮按 `count` 生成真实叶片（A=6 直叶、B=7 弯叶），并加前后盖环；
- 泵体做成剖切（后端开孔），保证转一圈的每个角度都能看到叶轮与片数。

## 二进制格式（`.bin`，`PMP3`）

```
header 40 B : 'PMP3', u16 version, u16 partCount, u32 totalVerts,
              u32 totalIdx, u32 flags(bit0=B), f32 radius, f32 anchorY, reserved
per-part 48 B: u16 id, u16 flags, u16 material, u8 rgba, u16 pad,
              u32 vStart, u32 vCount, u32 iStart, u32 iCount,
              f32 cx, f32 cy, f32 cz, f32 scale, reserved
vertices 12 B: i16 xyz(quantized by part scale), i8 nxyz, u8 uv, u8 pad
indices  u16: 全局顶点下标
```

每件按自身包围盒量化，`aPos * uScale + uOffset` 在顶点着色器里还原，节省带宽并保持小文件。

## 预算

| 文件 | 字节 | gzip |
| --- | --- | --- |
| `A-home.bin` | ~40 KiB | ~21 KiB |
| `A-impeller.bin` | ~17 KiB | ~8 KiB |
| `B-home.bin` | ~44 KiB | ~25 KiB |
| `B-impeller.bin` | ~21 KiB | ~10 KiB |
| `exhibits.json`（内联进首页） | ~2.5 KiB | ~1 KiB |
| JS + CSS（Vite 压缩） | ~228 KiB | ~72 KiB |

首圈实际相关的是“内联清单 + 当前泵整机 + 当前泵叶轮”，约 60–65 KiB；另一台泵的片段完全不发请求。
