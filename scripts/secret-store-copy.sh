#!/usr/bin/env bash
# Copy Elettro OS secrets to Parameter Store and compare, without ever showing a value (docs/admin/secret-store.md). CloudShell, root.
#   secret-store-copy.sh copy  <name or folder/> ...    Secrets Manager -> Parameter Store, then compare
#   secret-store-copy.sh check <name or folder/> ...    only compare: same / DIFFERENT / missing
#   secret-store-copy.sh back  <name or folder/> ...    Parameter Store -> Secrets Manager (only when a backup copy fell behind)
#   secret-store-copy.sh mode  <key> <sm|both|ps>       set one key of the switch, keeping the others
#   secret-store-copy.sh modes                          show the switch
# Names are written without the elettro-brand-os-dev/ prefix, e.g. "mastodon/" or "x-oauth".
set -euo pipefail
umask 077
E=elettro-brand-os-dev; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export AWS_PAGER=""
param() { echo "/$E/${1//@/_at_}"; }
sm_get() { aws secretsmanager get-secret-value --secret-id "$E/$1" --query SecretString --output json > "$T/sm" 2>"$T/err"; }
ps_get() { aws ssm get-parameter --with-decryption --name "$(param "$1")" --query Parameter.Value --output json > "$T/ps" 2>"$T/err"; }
expand() {
  local a
  for a in "$@"; do
    case $a in
      */) aws secretsmanager list-secrets --filters "Key=name,Values=$E/$a" --query 'SecretList[].Name' --output text | tr '\t' '\n' | grep "^$E/$a" | sed "s#^$E/##" ;;
      *) echo "$a" ;;
    esac
  done
}
compare() {
  sm_get "$1" || { echo "no Secrets Manager copy  $1"; return; }
  ps_get "$1" || { echo "missing                  $1"; return; }
  if python3 -c 'import json,sys;sys.exit(json.load(open(sys.argv[1]))!=json.load(open(sys.argv[2])))' "$T/sm" "$T/ps"; then echo "same                     $1"; else echo "DIFFERENT                $1"; fi
}
cmd=$1; shift
case $cmd in
  copy) for n in $(expand "$@"); do
      sm_get "$n"
      python3 - "$(param "$n")" "$T/sm" > "$T/in" <<'PY'
import json,sys
print(json.dumps({"Name":sys.argv[1],"Value":json.load(open(sys.argv[2])),"Type":"SecureString","Tier":"Standard","Overwrite":True}))
PY
      aws ssm put-parameter --cli-input-json "file://$T/in" >/dev/null; sleep 0.4; compare "$n"
    done ;;
  check) for n in $(expand "$@"); do compare "$n"; done ;;
  back) for n in $(expand "$@"); do
      ps_get "$n"
      python3 - "$E/$n" "$T/ps" > "$T/in" <<'PY'
import json,sys
print(json.dumps({"SecretId":sys.argv[1],"SecretString":json.load(open(sys.argv[2]))}))
PY
      aws secretsmanager put-secret-value --cli-input-json "file://$T/in" >/dev/null; compare "$n"
    done ;;
  mode)
    case $2 in sm|both|ps) ;; *) echo "mode must be sm, both or ps"; exit 1;; esac
    old=$(aws ssm get-parameter --name "/$E/_store" --query Parameter.Value --output text 2>"$T/err") || { grep -q ParameterNotFound "$T/err" || { cat "$T/err"; exit 1; }; old='{}'; }
    new=$(python3 -c 'import json,sys;c=json.loads(sys.argv[1]);c[sys.argv[2]]=sys.argv[3];print(json.dumps(c))' "$old" "$1" "$2")
    aws ssm put-parameter --name "/$E/_store" --type String --overwrite --value "$new" >/dev/null; echo "$new" ;;
  modes) aws ssm get-parameter --name "/$E/_store" --query Parameter.Value --output text ;;
  *) sed -n 3,9p "$0"; exit 1 ;;
esac
