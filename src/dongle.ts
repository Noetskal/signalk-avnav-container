/**
 * State of the o-charts USB dongle as seen by AvNav: "hidden" means AvNav has no
 * access to devices, "locked" that the udev rule on the host is missing. null
 * means unknown.
 */
export type DongleState = 'none' | 'hidden' | 'locked' | 'ready' | null;

const STATES = ['none', 'hidden', 'locked', 'ready'];

/**
 * Runs in the AvNav container, because only there the result is what the
 * o-charts plugin gets; Signal K may itself run in a container without USB.
 * Devices are identified through sysfs: opening every node would wake them up.
 */
const SCRIPT = `
[ -d "$1" ] || exit 0
for device in "$1"/*; do
  { read -r vendor <"$device/idVendor" && read -r product <"$device/idProduct"; } 2>/dev/null || continue
  [ "$vendor:$product" = 1547:1000 ] || continue
  read -r bus <"$device/busnum"
  read -r number <"$device/devnum"
  node=$(printf '%s/%03d/%03d' "$2" "$bus" "$number")
  if [ ! -e "$node" ]; then echo hidden
  elif (: <>"$node") 2>/dev/null; then echo ready
  else echo locked
  fi
  exit 0
done
echo none
`;

export function dongleCommand(
  sysfs = '/sys/bus/usb/devices',
  nodes = '/dev/bus/usb'
): string[] {
  return ['sh', '-c', SCRIPT, 'sh', sysfs, nodes];
}

export function parseDongle(output: string): DongleState {
  const state = output.trim();
  return STATES.includes(state) ? (state as DongleState) : null;
}
