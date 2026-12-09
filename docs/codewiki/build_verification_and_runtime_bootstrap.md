# 构建验证与运行时引导

`build_verification_and_runtime_bootstrap` 概览仓库级构建、持续集成和文档，以及 `packages/companion` 的包结构与运行入口。模块按维护范围划分：前者面向整个仓库，后者聚焦 Companion 包。

## 模块结构

```mermaid
flowchart TD
    A["构建验证与运行时引导"]
    B["仓库级构建、持续集成与文档"]
    C["Companion 包与运行入口"]
    D["仓库根目录"]
    E["packages/companion"]

    A --> B
    A --> C
    B -->|涉及目录| D
    C -->|涉及目录| E
```

图中连线表示文档归属和目录范围，不表示构建依赖或运行时调用顺序。现有资料未列出具体构建命令、持续集成任务或入口符号。

## 核心组件文档

- [仓库级构建、持续集成与文档](<build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md>)：修改仓库级构建验证、持续集成配置或文档时，从此处查阅。
- [Companion 包与运行入口](<build_verification_and_runtime_bootstrap/companion_package_and_entry_points.md>)：修改 `packages/companion` 的包配置或运行入口时，从此处查阅。