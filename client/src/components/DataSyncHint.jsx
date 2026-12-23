import { XMarkIcon } from '@heroicons/react/24/outline'

/**
 * The Data Sync plugin's own icon (the two blue arrows ATAK shows beside it in its plugin list), so a person can find
 * it in that list. Served from `public/assets/`. Decorative here: the text next to it names the plugin.
 */
export const DATA_SYNC_ICON_SRC = '/assets/data-sync.png'

const BANNER_CLASS =
  'text-sm text-blue-800 dark:text-blue-300 bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-800 rounded-lg'

function DataSyncIcon({ size }) {
  return (
    <img
      src={DATA_SYNC_ICON_SRC}
      alt=""
      width={size}
      height={size}
      className="flex-shrink-0 rounded-lg"
      style={{ width: size, height: size }}
    />
  )
}

/**
 * The "next step for ATAK" hint on the Dashboard's My Devices card. The state it conveys is carried by text; the icon
 * only helps a person spot the plugin in ATAK's list. `onDismiss` hides it (the caller persists the choice).
 *
 * @param {{onDismiss: () => void}} props
 */
export function DataSyncHint({ onDismiss }) {
  return (
    <div role="note" className={`flex items-start gap-3 px-4 py-3 mb-4 ${BANNER_CLASS}`}>
      <DataSyncIcon size={44} />
      <div className="flex-1 min-w-0">
        <p className="font-semibold">Next step for ATAK: install the Data Sync plugin</p>
        <p className="mt-0.5">
          Data Sync lets ATAK share mission data and files with your team. Look for the blue arrows icon.
        </p>
        <ol className="list-decimal list-inside mt-2 space-y-0.5">
          <li>
            In ATAK, open <b>Tools</b> &rarr; <b>Plugins</b>.
          </li>
          <li>
            Tap <b>Sync Now</b>.
          </li>
          <li>
            Find <b>Data Sync</b> in the list and tap <b>Install</b>.
          </li>
        </ol>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Hide the Data Sync hint"
        className="flex-shrink-0 inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium hover:bg-blue-100 dark:hover:bg-blue-900/50"
      >
        <XMarkIcon className="h-4 w-4" aria-hidden="true" />
        <span className="hidden sm:inline">Hide</span>
      </button>
    </div>
  )
}

/**
 * The one-line version for the ATAK tab of the Enrollment page, under the QR code.
 */
export function DataSyncEnrollNote() {
  return (
    <div role="note" className={`flex items-start gap-3 text-left px-3 py-2 mt-4 max-w-md mx-auto ${BANNER_CLASS}`}>
      <DataSyncIcon size={32} />
      <p>
        <b>After you enroll:</b> in ATAK open <b>Tools</b> &rarr; <b>Plugins</b>, tap <b>Sync Now</b> and install{' '}
        <b>Data Sync</b>.
      </p>
    </div>
  )
}
