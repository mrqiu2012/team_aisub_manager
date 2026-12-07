import { contextBridge, ipcRenderer } from "electron";
import type { Bridge } from "./types";
const api: Bridge = {
  launchMode: process.argv.includes("--choose-mode") ? "chooser" : process.argv.includes("--demo-workspace") ? "demo" : "normal",
  openMode: mode => ipcRenderer.invoke("launcher:open", mode),
  exportCSV: () => ipcRenderer.invoke("admin:export-data", "csv"),
  exportData: () => ipcRenderer.invoke("admin:export-data"),
  personAccess: (id, role) =>
    ipcRenderer.invoke("admin:person-access", id, role),
  personalLogin: (key) => ipcRenderer.invoke("person:login", key),
  personalLogout: () => ipcRenderer.invoke("person:logout"),
  employeeChoices: () => ipcRenderer.invoke("employee:choices"),
  employeeSignIn: (no, password) => ipcRenderer.invoke("employee:signin", no, password),
  employeeProfile: () => ipcRenderer.invoke("employee:profile"),
  employeeClaimDevice: () => ipcRenderer.invoke("employee:claim-device"),
  employeeLeave: () => ipcRenderer.invoke("employee:leave"),
  employeeAccounts: () => ipcRenderer.invoke("employee:accounts"),
  personalAccounts: () => ipcRenderer.invoke("person:accounts"),
  checklist: (id) => ipcRenderer.invoke("admin:checklist", id),
  onboardingDefaults: () => ipcRenderer.invoke("admin:onboarding-defaults"),
  saveOnboardingDefaults: (defaults) => ipcRenderer.invoke("admin:save-onboarding-defaults", defaults),
  prepareChecklist: (id) => ipcRenderer.invoke("admin:prepare-checklist", id),
  recordChecklist: (id, work, state, receiverId) =>
    ipcRenderer.invoke("admin:record-checklist", id, work, {
      state,
      receiverId,
    }),
  state: () => ipcRenderer.invoke("device:state"),
  setupAddress: () => ipcRenderer.invoke("device:setup-address"),
  setServerAddress: value => ipcRenderer.invoke("device:set-address", value),
  startReporting: () => ipcRenderer.invoke("device:start"),
  logoutLocal: eventID => ipcRenderer.invoke("device:logout-local", eventID),
  markLocalLogout: eventID => ipcRenderer.invoke("device:mark-local-logout", eventID),
  confirm: (eventID) => ipcRenderer.invoke("device:confirm", eventID),
  sync: () => ipcRenderer.invoke("device:sync"),
  startInAdmin: process.argv.includes("--admin-workspace"),
  operationLog: query => ipcRenderer.invoke("admin:operation-log", query),
  adminURL: () => ipcRenderer.invoke("admin:url"),
  scan: (loginTool) => ipcRenderer.invoke("device:scan", loginTool),
  adminLogin: (password) => ipcRenderer.invoke("admin:login", password),
  adminLogout: () => ipcRenderer.invoke("admin:logout"),
  accountCatalog: () => ipcRenderer.invoke("admin:accounts"),
  accountMembers: id => ipcRenderer.invoke("admin:account-members", id),
  accountDailyUsage: id => ipcRenderer.invoke("admin:account-daily-usage", id),
  changeAccountMembers: (id, input) => ipcRenderer.invoke("admin:account-members", id, input),
  personAccountHistory: id => ipcRenderer.invoke("admin:person-account-history", id),
  deviceLogouts: target => ipcRenderer.invoke("admin:device-logouts", target),
  requestDeviceLogout: target => ipcRenderer.invoke("admin:request-device-logout", target),
  createAccount: (input) => ipcRenderer.invoke("admin:create-account", input),
  ensureObservedAccount: target => ipcRenderer.invoke("admin:ensure-observed-account", target),
  editAccount: (id, input, currentSubscription) =>
    ipcRenderer.invoke("admin:edit-account", id, input, currentSubscription),
  retireAccount: (target) => ipcRenderer.invoke("admin:retire-account", target),
  reactivateAccount: (target) => ipcRenderer.invoke("admin:reactivate-account", target),
  accountActivity: (target, offset, limit) =>
    ipcRenderer.invoke("admin:account-activity", target, offset, limit),
  recordAccountActivity: (id, input) =>
    ipcRenderer.invoke("admin:record-account-activity", id, input),
  subscriptions: (accountId) => ipcRenderer.invoke("admin:subscriptions", accountId),
  createSubscription: (input) =>
    ipcRenderer.invoke("admin:create-subscription", input),
  editSubscription: (id, input) =>
    ipcRenderer.invoke("admin:subscription-edit", id, input),
  attachSubscription: (id, accountId) =>
    ipcRenderer.invoke("admin:subscription-attach", id, { accountId }),
  postSubscription: (id, input) =>
    ipcRenderer.invoke("admin:subscription-post", id, input),
  recordRenewal: (id, status) =>
    ipcRenderer.invoke("admin:subscription-renewal", id, { status }),
  wallet: () => ipcRenderer.invoke("admin:wallet"),
  depositWallet: (input) => ipcRenderer.invoke("admin:deposit-wallet", input),
  overview: (month) => ipcRenderer.invoke("admin:overview", month),
  tokenUsage: query => ipcRenderer.invoke("admin:token-usage", query),
  tasks: () => ipcRenderer.invoke("admin:tasks"),
  resolveTask: (input) => ipcRenderer.invoke("admin:resolve-task", input),
  inventory: () => ipcRenderer.invoke("admin:list"),
  directory: () => ipcRenderer.invoke("admin:directory"),
  savePerson: (id, input) => ipcRenderer.invoke("admin:save-people", id, input),
  offboardPerson: (id, left, logoutDevices) => ipcRenderer.invoke("admin:offboard", id, left, logoutDevices),
  saveDevice: (id, input) =>
    ipcRenderer.invoke("admin:save-devices", id, input),
  deactivateDevice: (id) => ipcRenderer.invoke("admin:deactivate", id),
  deviceHandover: id => ipcRenderer.invoke("admin:device-handover", id),
  transferDevice: (id, input) => ipcRenderer.invoke("admin:device-handover", id, input),
};
contextBridge.exposeInMainWorld("team", api);
