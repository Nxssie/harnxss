# with-secret — run one command with secrets from Vaultwarden (through rbw)
# exported only to that command, instead of keeping them in secrets.fish where
# every shell, agent and MCP inherits them.
#
#   with-secret HETZNER_API_KEY -- hcloud server list
#   with-secret HCLOUD_TOKEN=HETZNER_API_KEY -- hcloud server list
#   with-secret AWS_ACCESS_KEY_ID=r2:access_key -- aws s3 ls
#
# A bare VAR reads the item named VAR (the convention: folder "env", item
# name = variable name, value in the password). VAR=item reads that item's
# password; VAR=item:field reads a custom field (rbw get --field). Values never touch argv: they are exported as
# function-local variables, so they vanish when the command returns. If any
# lookup fails the command does not run. rbw asks for the master password
# through pinentry when the agent is locked (lock_timeout in rbw config).
function with-secret --description 'Run a command with secrets from rbw in its environment'
    set -l sep (contains --index -- -- $argv)
    if test -z "$sep"; or test $sep -eq 1; or test $sep -eq (count $argv)
        echo "usage: with-secret VAR[=item[:field]]... -- command [args...]" >&2
        return 2
    end
    set -l specs $argv[1..(math $sep - 1)]
    set -l cmd $argv[(math $sep + 1)..-1]

    # Callers started together (the MCP servers at session start) would each
    # open pinentry: the agent checks the lock before prompting, not during.
    # flock serializes them, and rbw unlock is a no-op once the first succeeds.
    if not rbw unlocked 2>/dev/null
        set -l lock (string replace -r '/$' '' -- (set -q XDG_RUNTIME_DIR; and echo $XDG_RUNTIME_DIR; or echo /tmp))/with-secret-unlock.lock
        flock $lock rbw unlock; or return 1
    end

    for spec in $specs
        set -l parts (string split -m 1 = -- $spec)
        if test (count $parts) -eq 1
            set parts $spec $spec
        end
        if test (count $parts) -ne 2; or test -z "$parts[2]"; or not string match -qr '^[A-Za-z_][A-Za-z0-9_]*$' -- $parts[1]
            echo "with-secret: bad spec '$spec' (want VAR, VAR=item or VAR=item:field)" >&2
            return 2
        end
        set -l ref (string split -r -m 1 : -- $parts[2])
        set -l value
        if test (count $ref) -eq 2
            set value (rbw get --field $ref[2] -- $ref[1])
        else
            set value (rbw get -- $parts[2])
        end
        if test $status -ne 0; or test -z "$value"
            echo "with-secret: no value for '$parts[2]'" >&2
            return 1
        end
        # -f: function scope, so the export outlives this loop but not the call.
        set -fx $parts[1] (string join \n -- $value)
    end

    $cmd
end
