mod activity;
mod appearance;
mod backup;
mod clipboard;
mod commands;
mod db;
mod docker;
mod docker_admin;
mod error;
mod glob;
mod known_hosts;
mod local_edit;
mod local_fs;
mod localcmd;
mod lockdown;
mod logbook;
mod monitor;
mod paths;
mod podman;
mod remote_edit;
mod remote_ops;
mod runner;
mod secret_source;
mod sftp;
mod ssh;
mod state;
mod store;
mod sudo;
mod term;
#[cfg(all(debug_assertions, unix))]
mod test_hook;
mod transfers;
mod tray;
mod vault;

use state::AppState;
use std::time::Duration;
use tauri::Manager;

/// Lock the vault after the configured idle period and tell the UI.
fn spawn_auto_lock(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(20)).await;
            let state = app.state::<AppState>();
            secret_source::expire(&state);
            let minutes = state.settings.lock().auto_lock_minutes;
            if minutes == 0 {
                continue;
            }
            let locked = {
                let mut v = state.vault.lock();
                if v.is_unlocked()
                    && v.last_activity.elapsed() > Duration::from_secs(minutes as u64 * 60)
                {
                    v.lock();
                    true
                } else {
                    false
                }
            };
            if locked {
                lockdown::locked(&app);
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    logbook::start();
    lockdown::protect_memory();
    let state = AppState::new().expect("failed to initialise Shellport config directory");
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(lockdown::stay_on_page())
        .manage(state)
        .setup(|app| {
            spawn_auto_lock(app.handle().clone());
            lockdown::watch_session(app.handle());
            appearance::watch(app.handle());
            appearance::apply(app.handle());
            local_edit::clean_leftovers();
            tray::refresh(app.handle());
            #[cfg(all(debug_assertions, unix))]
            test_hook::start(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::vault_status,
            commands::vault_create,
            commands::vault_unlock,
            commands::vault_unlock_keyring,
            commands::vault_lock,
            commands::vault_forget_device,
            commands::vault_change_password,
            commands::secrets_list,
            commands::secret_save,
            commands::secret_delete,
            commands::secret_reveal,
            commands::secret_copy,
            commands::secret_source_test,
            commands::key_setup,
            commands::key_file_info,
            commands::key_file_fix,
            commands::algorithm_catalog,
            commands::tunnels_list,
            commands::tunnel_open,
            commands::tunnel_stop,
            commands::secret_public_key,
            commands::secret_generate_key,
            commands::hosts_list,
            commands::host_save,
            commands::hosts_status,
            commands::hosts_export,
            commands::text_save,
            commands::hosts_import_preview,
            commands::hosts_import_file,
            commands::db_parse_url,
            commands::host_delete,
            commands::host_disconnect,
            commands::host_test,
            commands::hostkey_respond,
            commands::auth_prompt_respond,
            commands::forwards_active,
            commands::forward_stop,
            commands::ssh_config_preview,
            commands::ssh_config_import,
            commands::forward_start,
            commands::task_cancel,
            commands::tasks_active,
            commands::term_open_local,
            commands::term_open_ssh,
            commands::term_write,
            commands::term_write_b64,
            commands::term_resize,
            commands::term_close,
            commands::term_flow,
            commands::term_kill_tmux,
            commands::ssh_probe,
            commands::sftp_home,
            commands::sftp_list,
            commands::local_list,
            commands::local_home,
            commands::local_read_text,
            commands::local_pick_file,
            commands::open_url,
            commands::sftp_mkdir,
            commands::sftp_rename,
            commands::sftp_remove,
            commands::sftp_chmod,
            commands::sftp_read_text,
            commands::sftp_sudo_open,
            commands::sftp_sudo_close,
            commands::remote_compress,
            commands::remote_extract,
            commands::local_fs_pick,
            commands::local_fs_stat,
            commands::local_fs_list,
            commands::local_fs_read,
            commands::local_fs_create,
            commands::local_fs_append,
            commands::local_fs_append_raw,
            commands::local_edit_open,
            commands::local_edit_list,
            commands::local_edit_push,
            commands::local_edit_stop,
            commands::sftp_write_text,
            commands::transfer_add,
            commands::transfer_list,
            commands::transfer_pause,
            commands::transfer_resume,
            commands::transfer_cancel,
            commands::transfer_start_now,
            commands::transfer_clear,
            commands::monitor_sample,
            commands::host_commands,
            commands::docker_info,
            commands::docker_list,
            commands::docker_images,
            commands::docker_action,
            commands::docker_inspect,
            commands::docker_logs,
            commands::docker_exec,
            commands::docker_reset,
            commands::docker_disk_usage,
            commands::docker_prune,
            commands::docker_volumes,
            commands::docker_volume_create,
            commands::docker_volume_remove,
            commands::docker_volume_inspect,
            commands::docker_networks,
            commands::docker_network_create,
            commands::docker_network_remove,
            commands::docker_network_inspect,
            commands::docker_image_remove,
            commands::docker_image_pull,
            commands::docker_project_action,
            commands::docker_logs_multi,
            commands::system_dark,
            commands::system_info,
            commands::settings_get,
            commands::settings_save,
            commands::session_load,
            commands::session_save,
            commands::db_engines,
            commands::dbs_list,
            commands::db_save,
            commands::db_delete,
            commands::db_test,
            commands::db_connect,
            commands::db_disconnect,
            commands::db_children,
            commands::db_query,
            commands::db_completions,
            commands::db_definition,
            commands::db_explain,
            commands::db_table_info,
            commands::db_edit_rows,
            commands::db_pick_file,
            commands::db_export,
            commands::db_cancel,
            commands::db_tx_state,
            commands::library_get,
            commands::command_save,
            commands::command_delete,
            commands::workspace_save,
            commands::workspace_delete,
            commands::activity_list,
            commands::activity_delete,
            commands::activity_clear,
            commands::hosts_run,
            commands::host_logs_dir,
            commands::backup_export,
            commands::backup_pick,
            commands::backup_preview,
            commands::backup_import,
        ])
        .build(tauri::generate_context!())
        .expect("error while running Shellport")
        .run(|app, ev| {
            // Temp copies from "Open in my editor" don't outlive the app.
            if let tauri::RunEvent::Exit = ev {
                local_edit::stop_all(app);
            }
        });
}
