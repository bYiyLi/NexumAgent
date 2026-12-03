# C ABI 符号逐项映射矩阵

固定上游 v1.4.0，Commit `43d839c169979447d3f2773193fc99e41ee7fcde`，ABI Major 7。Header 90 个声明中，89 个生产声明分为 41 项 public Native、46 项内部 binding 与 2 项明确 unsupported。1 项 panic-injection 测试符号不发布。

分类真源为 [能力矩阵](capability-matrix.json)，本表与 [机器可读符号视图](ffi-symbol-matrix.json) 同步。公开 wrapper 返回复制的 JS 数据或受管引用。内部绑定负责布局、错误、借用访问与 Rust owner 释放。

| 模块 | 符号 | 暴露方式 | 验证责任 |
|---|---|---|---|
| ABI | `ad_abi_version` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| ABI | `ad_init` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Adapter | `ad_adapter_create` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Adapter | `ad_adapter_create_with_session` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Observation | `ad_snapshot` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Other | `ad_execute_by_ref` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Memory Ownership | `ad_free_string` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Adapter | `ad_adapter_destroy` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| ABI Size Getters | `ad_wait_args_size` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| ABI Size Getters | `ad_drag_params_size` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| ABI Size Getters | `ad_action_size` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Actions / Input / Windows | `ad_execute_action` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Actions / Input / Windows | `ad_execute_action_with_policy` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Actions / Input / Windows | `ad_execute_ref_action_exact_with_policy` | upstream-unsupported | 固定 ABI 7 返回 ACTION_NOT_SUPPORTED，保留原始错误。 |
| Memory Ownership | `ad_free_handle` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Other | `ad_resolve_element_exact` | upstream-unsupported | 固定 ABI 7 返回 ACTION_NOT_SUPPORTED，保留原始错误。 |
| Memory Ownership | `ad_free_action_result` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| System / Permissions | `ad_check_permissions` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Apps | `ad_close_app` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Apps | `ad_launch_app_exact` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| List Accessors / Queries | `ad_list_apps` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| List Accessors / Queries | `ad_app_list_count` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| List Accessors / Queries | `ad_app_list_get` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| List Accessors / Queries | `ad_app_list_free` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Other | `ad_execute_by_ref_timeout` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Observation | `ad_status` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Trace / Logging | `ad_trace_export` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Trace / Logging | `ad_trace_show` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Observation | `ad_version` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Observation | `ad_wait` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| List Accessors / Queries | `ad_list_displays` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| List Accessors / Queries | `ad_display_list_count` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| List Accessors / Queries | `ad_display_list_get` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| List Accessors / Queries | `ad_display_list_free` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Error | `ad_last_error_code` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Error | `ad_last_error_message` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Error | `ad_last_error_suggestion` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Error | `ad_last_error_platform_detail` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Error | `ad_last_error_details` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Error | `ad_last_error_delivery_semantics` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Clipboard | `ad_get_clipboard` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Clipboard | `ad_set_clipboard` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Clipboard | `ad_clear_clipboard` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Actions / Input / Windows | `ad_drag` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Actions / Input / Windows | `ad_mouse_event` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Actions / Input / Windows | `ad_mouse_event_with_modifiers` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Actions / Input / Windows | `ad_mouse_wheel` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Trace / Logging | `ad_set_log_callback` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Notifications | `ad_notification_action` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Notifications | `ad_dismiss_notification` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Notifications | `ad_dismiss_all_notifications` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Notifications | `ad_dismiss_all_notifications_free` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Notifications | `ad_list_notifications` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Notifications | `ad_notification_list_count` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Notifications | `ad_notification_list_get` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Notifications | `ad_notification_list_free` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Observation | `ad_find_exact` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Observation | `ad_get` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Observation | `ad_is_exact` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Test | `ad_test_panic_boundary` | test-only | panic-injection 测试专用，生产库与 npm 制品排除。 |
| Screenshot / Image | `ad_image_buffer_data` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Screenshot / Image | `ad_image_buffer_size` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Screenshot / Image | `ad_image_buffer_width` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Screenshot / Image | `ad_image_buffer_height` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Screenshot / Image | `ad_image_buffer_format` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Screenshot / Image | `ad_image_buffer_scale_factor` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Other | `ad_screenshot` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Other | `ad_screenshot_window_exact` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Screenshot / Image | `ad_image_buffer_free` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| List Accessors / Queries | `ad_list_surfaces_exact` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| List Accessors / Queries | `ad_exact_surface_list_count` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| List Accessors / Queries | `ad_exact_surface_list_get` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| List Accessors / Queries | `ad_exact_surface_list_free` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Memory Ownership | `ad_free_tree` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Observation | `ad_get_tree_exact` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| ABI Size Getters | `ad_action_result_size` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| ABI Size Getters | `ad_action_step_size` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| ABI Size Getters | `ad_display_info_size` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| ABI Size Getters | `ad_element_state_size` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| ABI Size Getters | `ad_exact_ref_entry_size` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| ABI Size Getters | `ad_exact_surface_info_size` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| ABI Size Getters | `ad_exact_window_info_size` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| ABI Size Getters | `ad_ref_entry_size` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Actions / Input / Windows | `ad_focus_window_exact` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| Memory Ownership | `ad_release_exact_window_fields` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| List Accessors / Queries | `ad_list_windows_exact` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |
| List Accessors / Queries | `ad_exact_window_list_count` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| List Accessors / Queries | `ad_exact_window_list_get` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| List Accessors / Queries | `ad_exact_window_list_free` | binding-internal | 内部绑定，按调用路径验证布局、TLS、borrowed 复制或 Rust owner 释放。 |
| Actions / Input / Windows | `ad_window_op_exact` | public-native | 通过安全 typed wrapper 暴露结果或受管引用，原生内存仍由所属 Worker 管理。 |

## Nexum 增补

| 符号 | 用途 |
|---|---|
| `ad_set_helper_directory` | 在创建 Adapter 前设置本 npm 包随附的 Helper 目录；进程级、设置后不可切换 |
| `ad_adapter_create_with_context` | 新增兼容 Adapter 创建入口，接收 session_id 与可信 agent_id；multi-agent 配置从 Session manifest 读取 |
| `ad_command_execute` | 通过共享 Rust Command Runtime 执行完整 CLI 命令；输入为版本化 JSON Request，输出为 AdCommandOutput |
| `ad_command_output_size` | 返回新增 AdCommandOutput 结构体大小 |
| `ad_command_output_free` | 释放 AdCommandOutput 中 Rust 所有的 JSON 与缓冲区 |

函数签名、AdCommandOutput layout 和 ownership 见 [FFI 合同](ffi.md)。新增 5 项后发行库应有 94 个生产导出。验收分别覆盖符号存在、安全调用、真实系统结果和释放，ABI 升级后重新核对。
