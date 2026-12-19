/**
 * A phone with a question mark inside it: the icon of "I lost my phone".
 *
 * Heroicons has no such icon, and the plain phone (`DevicePhoneMobileIcon`) is what the My Devices heading right beside
 * the button already uses, so the two could not be told apart. Drawn to match the Heroicons outline set: a 24x24 box,
 * 1.5 stroke, round caps and joins, `currentColor`. The body has no speaker or home bar so the mark has room; the mark
 * is the one inside Heroicons' own `QuestionMarkCircleIcon`, moved to sit in the middle of the phone.
 *
 * Decorative by default (`aria-hidden`): the button beside it carries the accessible name. Takes the same props as a
 * Heroicons component, so `className` sizes it.
 *
 * @param {import('react').SVGProps<SVGSVGElement>} props
 */
export default function PhoneQuestionIcon(props) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      fill="none"
      viewBox="0 0 24 24"
      strokeWidth={1.5}
      stroke="currentColor"
      aria-hidden="true"
      data-icon="phone-question"
      {...props}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M8.25 1.5h7.5A2.25 2.25 0 0 1 18 3.75v16.5a2.25 2.25 0 0 1-2.25 2.25h-7.5A2.25 2.25 0 0 1 6 20.25V3.75A2.25 2.25 0 0 1 8.25 1.5Z"
      />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M9.75 8.6c1.2-1.05 3.3-1.05 4.5 0 1.2 1.05 1.2 2.75 0 3.8-.2.18-.43.33-.68.45-.7.35-1.32.93-1.32 1.7v.5M12 17.4h.008v.008H12V17.4Z"
      />
    </svg>
  )
}
