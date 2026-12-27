/**
 * Per-action read/write classification.
 *
 * SEPARATE FROM THE SAFETY TIERS, deliberately. A tier says how much ceremony an
 * action needs before it runs; this says whether it changes anything at all. Both
 * are consulted, and `src/__tests__/action-access.test.ts` asserts every action
 * carries both.
 *
 * "read" means the action changes nothing on the server AND opens no outbound
 * connection to a host the caller chooses. The second half matters: verifying a
 * cloud credential or scanning a remote SSH host key mutates nothing locally, but
 * it makes this server connect somewhere on a caller's say-so, which is not
 * something a read-only process should do.
 *
 * ⚠ CLASSIFY BY WHAT THE UPSTREAM METHOD DOES, NEVER BY THE ACTION'S NAME. The
 * name is unreliable in both directions and this was measured, not assumed:
 * `disk_smart_test_run` starts no test (it is an informational stub),
 * `network_rollback_changes` and `network_checkin` both write, `app_redeploy`
 * recreates containers, `bootenv_keep` sets a flag, `*_abort` stops a running
 * job, `alertservice_test` sends a notification off the box, and
 * `pool.attachments` is a plural noun that reads. Three separate attempts to
 * derive this table from method or action names produced wrong answers in both
 * directions, which is why it is written out by hand and gated by a test.
 *
 * An action absent from this table is treated as a write and withheld in
 * read-only mode, so an action added later is withheld until it is classified.
 */
export type ActionAccess = "read" | "write";

export const ACTION_ACCESS: Record<string, ActionAccess> = {
  // ---- acme ----
  acme_dns_authenticator_create: "write",
  acme_dns_authenticator_delete: "write",
  acme_dns_authenticator_list: "read",
  // ---- alert ----
  alert_categories: "read",
  alert_dismiss: "write",
  alert_list: "read",
  alert_policies: "read",
  alert_restore: "write",
  // ---- alertservice ----
  alertservice_create: "write",
  alertservice_delete: "write",
  alertservice_list: "read",
  alertservice_test: "write", // sends a notification to an external service
  alertservice_update: "write",
  // ---- api ----
  api_key_create: "write",
  api_key_delete: "write",
  api_key_list: "read",
  // ---- app ----
  app_available: "read",
  app_categories: "read",
  app_create: "write",
  app_delete: "write",
  app_get: "read",
  app_list: "read",
  app_outdated_images: "read",
  app_pull_images: "write",
  app_redeploy: "write", // app.redeploy recreates containers
  app_rollback: "write",
  app_start: "write",
  app_stop: "write",
  app_update: "write",
  app_upgrade: "write",
  // ---- audit ----
  audit_config: "read",
  audit_config_update: "write",
  audit_query: "read",
  // ---- boot ----
  boot_attach_disk: "write", // boot.attach
  boot_detach_disk: "write",
  boot_scrub: "write",
  boot_state: "read",
  // ---- bootenv ----
  bootenv_activate: "write",
  bootenv_create: "write",
  bootenv_delete: "write",
  bootenv_keep: "write", // boot.environment.keep sets the keep flag
  bootenv_list: "read",
  // ---- certificate ----
  certificate_acme_servers: "read",
  certificate_create: "write",
  certificate_delete: "write",
  certificate_get: "read",
  certificate_list: "read",
  // ---- cloud ----
  cloud_backup_abort: "write", // aborts a running job
  cloud_backup_create: "write",
  cloud_backup_delete: "write",
  cloud_backup_list: "read",
  cloud_backup_run: "write",
  cloud_backup_snapshots: "read",
  cloud_backup_update: "write",
  // ---- cloudsync ----
  cloudsync_abort: "write", // aborts a running job
  cloudsync_create: "write",
  cloudsync_credentials_create: "write",
  cloudsync_credentials_delete: "write",
  cloudsync_credentials_list: "read",
  cloudsync_credentials_update: "write",
  cloudsync_credentials_verify: "write", // authenticates outbound to a host the caller names
  cloudsync_delete: "write",
  cloudsync_get: "read",
  cloudsync_list: "read",
  cloudsync_list_buckets: "read",
  cloudsync_list_directory: "read",
  cloudsync_providers: "read",
  cloudsync_restore: "write",
  cloudsync_run: "write",
  cloudsync_update: "write",
  // ---- cronjob ----
  cronjob_create: "write",
  cronjob_delete: "write",
  cronjob_list: "read",
  cronjob_run: "write",
  cronjob_update: "write",
  // ---- dataset ----
  dataset_create: "write",
  dataset_delete: "write",
  dataset_encryption_summary: "read",
  dataset_get: "read",
  dataset_get_quota: "read",
  dataset_list: "read",
  dataset_lock: "write",
  dataset_promote: "write",
  dataset_set_permissions: "write",
  dataset_set_quota: "write",
  dataset_unlock: "write",
  dataset_update: "write",
  dataset_zfs_query: "read",
  // ---- directory ----
  directory_services_cache_refresh: "write", // runs a job that rebuilds the directory cache
  directory_services_config: "read",
  directory_services_leave: "write",
  directory_services_status: "read",
  directory_services_update: "write",
  // ---- disk ----
  disk_get: "read",
  disk_list: "read",
  disk_smart_test_list: "read",
  disk_smart_test_run: "read", // (none: informational stub)
  disk_temperatures: "read",
  disk_update: "write",
  disk_wipe: "write",
  // ---- docker ----
  docker_config: "read",
  docker_config_update: "write",
  docker_status: "read",
  // ---- filesystem ----
  filesystem_chown: "write",
  filesystem_disk_usage: "read", // filesystem.stat + listdir, bounded walk
  filesystem_get: "read", // HTTPS /_download pipe
  filesystem_get_acl: "read",
  filesystem_listdir: "read",
  filesystem_mkdir: "write",
  filesystem_put: "write", // HTTPS /_upload pipe + filesystem.stat
  filesystem_set_acl: "write",
  filesystem_set_permissions: "write",
  filesystem_stat: "read",
  // ---- ftp ----
  ftp_config: "read",
  ftp_config_update: "write",
  // ---- group ----
  group_create: "write",
  group_delete: "write",
  group_get: "read",
  group_list: "read",
  group_update: "write",
  // ---- initshutdown ----
  initshutdown_create: "write",
  initshutdown_delete: "write",
  initshutdown_list: "read",
  initshutdown_update: "write",
  // ---- iscsi ----
  iscsi_extent_create: "write",
  iscsi_extent_delete: "write",
  iscsi_extent_list: "read",
  iscsi_extent_update: "write",
  iscsi_global_config: "read",
  iscsi_global_config_update: "write",
  iscsi_initiator_create: "write",
  iscsi_initiator_delete: "write",
  iscsi_initiator_list: "read",
  iscsi_portal_create: "write",
  iscsi_portal_delete: "write",
  iscsi_portal_list: "read",
  iscsi_portal_update: "write",
  iscsi_sessions: "read",
  iscsi_target_create: "write",
  iscsi_target_delete: "write",
  iscsi_target_list: "read",
  iscsi_target_update: "write",
  iscsi_targetextent_create: "write",
  iscsi_targetextent_delete: "write",
  iscsi_targetextent_list: "read",
  // ---- job ----
  job_get: "read",
  job_list: "read",
  // ---- kerberos ----
  kerberos_config: "read",
  kerberos_keytab_list: "read",
  kerberos_realm_list: "read",
  // ---- keychaincredential ----
  keychaincredential_create: "write",
  keychaincredential_delete: "write",
  keychaincredential_generate_ssh_key: "write",
  keychaincredential_list: "read",
  keychaincredential_remote_ssh_scan: "write", // connects outbound to a host the caller names
  // ---- mail ----
  mail_config: "read",
  mail_send: "write",
  mail_update: "write",
  // ---- network ----
  network_checkin: "write", // interface.checkin cancels the rollback timer and makes staged network changes permanent
  network_commit_changes: "write",
  network_config: "read",
  network_config_update: "write",
  network_interface_create: "write",
  network_interface_delete: "write",
  network_interface_get: "read",
  network_interface_list: "read",
  network_interface_update: "write",
  network_ipmi_info: "read",
  network_rollback_changes: "write",
  network_static_route_create: "write",
  network_static_route_delete: "write",
  network_static_route_list: "read",
  network_summary: "read",
  // ---- nfs ----
  nfs_client_count: "read",
  nfs_config: "read",
  nfs_config_update: "write",
  nfs_share_create: "write",
  nfs_share_delete: "write",
  nfs_share_get: "read",
  nfs_share_list: "read",
  nfs_share_update: "write",
  // ---- pool ----
  pool_attachments: "read",
  pool_create: "write",
  pool_export: "write",
  pool_get: "read",
  pool_get_disks: "read",
  pool_list: "read", // pool.query
  pool_replace_disk: "write",
  pool_scrub: "write",
  pool_status: "read",
  pool_update: "write",
  // ---- privilege ----
  privilege_create: "write",
  privilege_delete: "write",
  privilege_list: "read",
  privilege_update: "write",
  // ---- replication ----
  replication_create: "write",
  replication_delete: "write",
  replication_get: "read",
  replication_list: "read",
  replication_restore: "write",
  replication_run: "write",
  replication_update: "write",
  // ---- reporting ----
  reporting_config: "read",
  reporting_get_data: "read",
  reporting_graphs: "read",
  // ---- rsync ----
  rsync_task_create: "write",
  rsync_task_delete: "write",
  rsync_task_list: "read",
  rsync_task_run: "write",
  rsync_task_update: "write",
  // ---- service ----
  service_get: "read",
  service_list: "read",
  service_restart: "write",
  service_start: "write",
  service_stop: "write",
  service_update: "write",
  // ---- smb ----
  smb_config: "read",
  smb_config_update: "write",
  smb_share_create: "write",
  smb_share_delete: "write",
  smb_share_get: "read",
  smb_share_list: "read",
  smb_share_update: "write",
  // ---- snapshot ----
  snapshot_clone: "write",
  snapshot_create: "write",
  snapshot_delete: "write",
  snapshot_get: "read",
  snapshot_list: "read",
  snapshot_rollback: "write",
  snapshot_task_create: "write",
  snapshot_task_delete: "write",
  snapshot_task_list: "read",
  snapshot_task_run: "write",
  snapshot_task_update: "write",
  // ---- snmp ----
  snmp_config: "read",
  snmp_config_update: "write",
  // ---- ssh ----
  ssh_config: "read",
  ssh_config_update: "write",
  // ---- system ----
  system_advanced_config: "read",
  system_config_download: "read", // (none: informational stub)
  system_config_upload: "write",
  system_general_config: "read",
  system_general_update: "write",
  system_info: "read",
  system_mcp_version: "read", // (none: local build string)
  system_whoami: "read", // auth.me
  system_ntp_server_create: "write",
  system_ntp_server_delete: "write",
  system_ntp_servers: "read",
  system_reboot: "write",
  system_shutdown: "write",
  system_version: "read",
  // ---- truenas ----
  truenas_api_call: "write", // (tier 0: never registered)
  // ---- tunable ----
  tunable_create: "write",
  tunable_delete: "write",
  tunable_list: "read",
  tunable_update: "write",
  // ---- update ----
  update_apply: "write",
  update_check: "read",
  update_config: "read",
  update_config_set: "write",
  update_download: "write",
  // ---- ups ----
  ups_config: "read",
  ups_config_update: "write",
  // ---- user ----
  user_create: "write",
  user_delete: "write",
  user_get: "read",
  user_list: "read",
  user_set_password: "write",
  user_shell_choices: "read",
  user_update: "write",
  // ---- vm ----
  vm_available_memory: "read",
  vm_clone: "write",
  vm_create: "write",
  vm_delete: "write",
  vm_device_create: "write",
  vm_device_delete: "write",
  vm_device_list: "read",
  vm_device_update: "write",
  vm_display_uri: "read",
  vm_get: "read",
  vm_list: "read",
  vm_restart: "write",
  vm_start: "write",
  vm_status: "read",
  vm_stop: "write",
  vm_update: "write",
};

/** Actions that change something, derived — never written out as a number. */
export function writeActions(): string[] {
  return Object.keys(ACTION_ACCESS).filter((a) => ACTION_ACCESS[a] === "write");
}

/** Fail closed: an unclassified action counts as a write. */
export function isReadAction(action: string): boolean {
  return ACTION_ACCESS[action] === "read";
}
