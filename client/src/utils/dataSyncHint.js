/**
 * Decisions behind the "install the Data Sync plugin" hint shown to ATAK users (pure logic, no React import).
 *
 * TAK Server serves the Data Sync plugin from its update server (`:8443/update`), but ATAK cannot be told to install a
 * plugin: the first install is always manual (Plugins, Sync Now, Install). The hint walks a person through that once
 * they have an ATAK device.
 *
 * TAK Server cannot see which plugins a device has installed, so the hint cannot clear itself. The person dismisses
 * it, and the choice is kept in `localStorage` per user on this browser.
 */

/**
 * Is this device an ATAK device that still counts? `clientType` 'android' is a Client_Uid starting `ANDROID-`
 * (`server/utils/clientType.js`); CloudTAK sessions with an ANDROID- prefix are classified 'cloudtak' first, and the
 * other clients are not Android, so in practice this is ATAK. A revoked certificate is not a device in use.
 *
 * @param {*} device one entry of the My Devices list
 * @returns {boolean}
 */
export function isAtakDevice(device) {
  return Boolean(device) && typeof device === 'object' && device.clientType === 'android' && device.revoked !== true
}

/**
 * Does the list hold at least one ATAK device? Tolerates anything that is not a list.
 *
 * @param {*} devices
 * @returns {boolean}
 */
export function hasAtakDevice(devices) {
  return Array.isArray(devices) && devices.some(isAtakDevice)
}

/**
 * The storage key for one person's dismissal. Per user, so a shared browser does not hide the hint for the next
 * person. A user with neither id nor username gets no key (and so can never persist a dismissal).
 *
 * @param {{id?: *, username?: *}|null|undefined} user
 * @returns {string|null}
 */
export function dataSyncHintStorageKey(user) {
  const who = user && (user.id ?? user.username)
  if (who === undefined || who === null || who === '') return null
  return `ttm.dataSyncHint.dismissed.${String(who)}`
}

/**
 * Has the person dismissed the hint? Storage that is missing or throws (private browsing, blocked cookies) reads as
 * "not dismissed", so a storage fault never hides the hint for good.
 *
 * @param {string|null} key
 * @param {Storage|undefined} [storage]
 * @returns {boolean}
 */
export function isDataSyncHintDismissed(key, storage = globalThis.localStorage) {
  if (!key) return false
  try {
    return storage?.getItem(key) === '1'
  } catch {
    return false
  }
}

/**
 * Remember the dismissal. Best effort: a storage fault is swallowed, and the caller still hides the hint for this
 * page view.
 *
 * @param {string|null} key
 * @param {Storage|undefined} [storage]
 * @returns {void}
 */
export function dismissDataSyncHint(key, storage = globalThis.localStorage) {
  if (!key) return
  try {
    storage?.setItem(key, '1')
  } catch {
    // Not persisted; see above.
  }
}
