# pi.fish — defaults for the Pi coding agent.
#
# PI_DEFAULT_MODEL is read by tools/pi/extensions/default-model.ts and applied
# to every fresh Pi session; it is skipped for resumed/forked/reloaded sessions
# and whenever --model/--provider/--models is passed explicitly.
#
# It sits on top of ~/.pi/agent/settings.json, which install.sh copies only once
# because Pi rewrites it at runtime (model, thinking level, changelog marker) —
# it has already drifted once, so the exported variable is the stable control
# point for the startup model. Format: provider/model-id, or a bare id that is
# unique across providers.
set -gx PI_DEFAULT_MODEL "llm/nan-deepseek-v4-flash"
