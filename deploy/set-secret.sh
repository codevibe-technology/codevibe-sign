#!/bin/sh
# Sets one variable in .env without showing its value.
#
#   ./set-secret.sh RAZORPAY_KEY_SECRET        asks for the value; nothing is echoed
#   ./set-secret.sh --unset RAZORPAY_KEY_SECRET
#   ./set-secret.sh --yes NAME                 accepts a value that only draws a warning
#
# The value is read from the terminal, so it never appears in the shell history or in the
# process list. The previous .env is kept next to it as .env.bak-<time>. Run ./restart.sh
# afterwards so the app picks the change up.
#
# A badly pasted value is refused before anything is written: an empty value, more than one
# line, a space or tab at the start or the end, a control character, or a value wrapped in
# quotes. A value that may be right but often is not (a space or quote inside, or a known
# setting without its usual shape) needs a "y" at the prompt, or --yes when there is no
# terminal. Messages say what is wrong, never the value or any part of it.
set -eu

usage() {
  echo "Usage: $0 [--yes] [--unset] NAME" >&2
  exit 2
}

unset_only=0
assume_yes=0
while [ $# -gt 0 ]; do
  case $1 in
    --unset) unset_only=1 ;;
    --yes | -y) assume_yes=1 ;;
    --)
      shift
      break
      ;;
    -*) usage ;;
    *) break ;;
  esac
  shift
done
[ $# -eq 1 ] || usage
name=$1
if ! printf '%s' "$name" | grep -Eq '^[A-Z][A-Z0-9_]*$'; then
  echo "NAME must be capital letters, digits and underscores, for example RAZORPAY_KEY_ID" >&2
  exit 2
fi

dir=$(cd "$(dirname "$0")" && pwd)
env_file=${ENV_FILE:-$dir/.env}
# .env may be a link to a file kept outside the release folder; write to the real file.
if [ -L "$env_file" ]; then
  env_file=$(readlink -f "$env_file")
fi
if [ ! -f "$env_file" ]; then
  echo "$env_file does not exist. Copy .env.example to .env first." >&2
  exit 1
fi

# Stops without writing anything. $1 says what is wrong with the value, never the value.
refuse() {
  echo "$name was not changed: the value $1." >&2
  echo "Run the command again and paste only the raw value, with nothing around it." >&2
  exit 1
}

warnings=''
warn() {
  warnings="$warnings  - $1
"
}

# True when the value matches the extended regular expression $1. printf is a shell builtin,
# so the value never shows up in the process list.
matches() {
  printf '%s' "$value" | grep -Eq -- "$1"
}

value=''
extra=''
if [ "$unset_only" -eq 0 ]; then
  if [ -t 0 ]; then
    printf 'Value for %s (input is hidden): ' "$name" >&2
    saved_tty=$(stty -g)
    stty -echo
    trap 'stty "$saved_tty"' EXIT INT TERM
    IFS= read -r value || true
    # A paste of several lines leaves the rest waiting on the terminal, where the shell would
    # run it as commands once this script ends. Take whatever is still waiting (for a tenth of
    # a second) so the paste is refused here instead.
    stty -icanon min 0 time 1
    extra=$(dd bs=65536 count=1 2>/dev/null | tr -d '\r\n') || extra=''
    stty "$saved_tty"
    trap - EXIT INT TERM
    printf '\n' >&2
  else
    IFS= read -r value || true
    extra=$(tr -d '\r\n')
  fi

  # Terminals and Windows editors may end a pasted line with a carriage return.
  cr=$(printf '\r')
  value=${value%"$cr"}
  tab=$(printf '\t')

  if [ -n "$extra" ]; then
    refuse "has more than one line"
  fi
  if [ -z "$value" ]; then
    refuse "is empty (to remove $name, use --unset)"
  fi
  case $value in
    " "*) refuse "has a space at the start" ;;
    "$tab"*) refuse "has a tab at the start" ;;
  esac
  case $value in
    *" ") refuse "has a space at the end" ;;
    *"$tab") refuse "has a tab at the end" ;;
  esac
  if printf '%s' "$value" | tr -d '\t' | LC_ALL=C grep -q '[[:cntrl:]]'; then
    refuse "contains a control character, such as a carriage return"
  fi
  case $value in
    "'"*"'" | '"'*'"') refuse "is wrapped in quotes" ;;
  esac

  case $value in
    *" "* | *"$tab"*) warn "it has a space or tab inside" ;;
  esac
  case $value in
    *"'"* | *'"'*) warn "it has a quote character inside" ;;
  esac

  # Settings with a known shape. A mismatch is usually a copy of the wrong field.
  length=${#value}
  case $name in
    GOOGLE_CLIENT_ID)
      matches '^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$' ||
        warn "it does not look like a Google client ID (digits-letters.apps.googleusercontent.com); it is $length characters long"
      ;;
    GOOGLE_CLIENT_SECRET)
      matches '^GOCSPX-[A-Za-z0-9_-]+$' ||
        warn "it does not look like a Google client secret (GOCSPX- then letters, digits, - or _); it is $length characters long"
      ;;
    RAZORPAY_KEY_ID)
      matches '^rzp_(live|test)_[A-Za-z0-9]+$' ||
        warn "it does not look like a Razorpay key ID (rzp_live_... or rzp_test_...)"
      ;;
    DATABASE_URL)
      matches '^postgres(ql)?://' || warn "it does not start with postgres:// or postgresql://"
      ;;
    *_URL)
      matches '^https?://' || warn "it does not start with http:// or https://"
      ;;
    AUTH_SECRET | SIGN_SESSION_SECRET)
      [ "$length" -ge 32 ] ||
        warn "the app needs at least 32 characters here; it is $length characters long"
      ;;
    SINGLE_WORKSPACE | AUTO_MIGRATE | TRUST_PROXY | WEBHOOK_ALLOW_INSECURE | SEAL_ALLOW_WEAK_KEY | SEAL_TSA_REQUIRED)
      matches '^(true|false|1|0)$' || warn "it should be true or false"
      ;;
    BILLING_LIVE)
      matches '^([Tt][Rr][Uu][Ee]|[Ff][Aa][Ll][Ss][Ee]|1|0)$' || warn "it should be true or false"
      ;;
    SIGN_TICK_SECONDS | SESSION_IDLE_MINUTES | SESSION_MAX_HOURS)
      matches '^[0-9]+$' || warn "it should be a whole number"
      ;;
    SIGN_HOST)
      matches '^[A-Za-z0-9.-]+$' ||
        warn "it should be a host name only, such as sign.example.com, without https:// or a path"
      ;;
  esac

  if [ -n "$warnings" ]; then
    echo "Check the value for $name:" >&2
    printf '%s' "$warnings" >&2
    if [ "$assume_yes" -eq 1 ]; then
      echo "Writing it anyway (--yes)." >&2
    elif [ -t 0 ]; then
      printf 'Some real values look like this. Write it anyway? [y/N] ' >&2
      answer=''
      IFS= read -r answer || true
      case $answer in
        y | Y | yes | Yes | YES) ;;
        *)
          echo "$name was not changed." >&2
          exit 1
          ;;
      esac
    else
      echo "$name was not changed. If the value is right, run again with --yes." >&2
      exit 1
    fi
  fi
fi

umask 077
tmp=$(mktemp "$env_file.tmp.XXXXXX")
trap 'rm -f "$tmp"' EXIT
grep -v -E "^[[:space:]]*(export[[:space:]]+)?$name=" "$env_file" > "$tmp" || true
if [ "$unset_only" -eq 0 ]; then
  # Single quotes keep every character as typed. A value that itself holds a single quote is
  # written in double quotes, with the characters Compose treats specially escaped.
  case $value in
    *"'"*)
      escaped=$(printf '%s' "$value" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/\\$/g')
      printf '%s="%s"\n' "$name" "$escaped" >> "$tmp"
      ;;
    *)
      printf "%s='%s'\n" "$name" "$value" >> "$tmp"
      ;;
  esac
fi

# The backup keeps the previous .env; restart.sh rolls back to the newest one if the app does
# not come up. Two changes in the same second get -2, -3 and so on, so no backup is replaced.
backup="$env_file.bak-$(date -u +%Y%m%dT%H%M%SZ)"
if [ -e "$backup" ]; then
  n=2
  while [ -e "$backup-$n" ]; do n=$((n + 1)); done
  backup="$backup-$n"
fi
cp -p "$env_file" "$backup"
chmod 600 "$tmp"
mv "$tmp" "$env_file"
trap - EXIT
if [ "$unset_only" -eq 1 ]; then
  echo "$name removed"
else
  echo "$name set"
fi
