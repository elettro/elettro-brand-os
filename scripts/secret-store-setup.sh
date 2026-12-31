#!/usr/bin/env bash
# Permissions + helper Lambda for the Parameter Store move (docs/admin/secret-store.md). Run in CloudShell (root), safe to re-run.
# Usage: bash secret-store-setup.sh <helper zip>     Changes no secret and no switch.
set -euf -o pipefail   # -f: "x/*" is a policy pattern, not files
ZIP=${1:?path to elettro-brand-os-dev-secret-store.zip}
A=656260749296; R=us-east-1; E=elettro-brand-os-dev; P="arn:aws:ssm:$R:$A:parameter/$E"
HELPER=$E-secret-store; POLICY=ElettroSecretStore
export AWS_PAGER=""

json() { printf '"%s",' "$@" | sed 's/,$//'; }
# grant <role> "<readable names>" "<folders that can be listed>" "<folders that can be written>"
grant() {
  local role=$1 read=("$P/_store") list=() write=() n
  for n in $2; do read+=("$P/$n"); done
  for n in $3; do list+=("$P/$n" "$P/$n/" "$P/$n/*"); done
  for n in $4; do write+=("$P/$n/*"); done
  local s="{\"Effect\":\"Allow\",\"Action\":\"ssm:GetParameter\",\"Resource\":[$(json "${read[@]}")]}"
  [ -z "$3" ] || s="$s,{\"Effect\":\"Allow\",\"Action\":\"ssm:GetParametersByPath\",\"Resource\":[$(json "${list[@]}")]}"
  [ -z "$4" ] || s="$s,{\"Effect\":\"Allow\",\"Action\":\"ssm:PutParameter\",\"Resource\":[$(json "${write[@]}")]}"
  aws iam put-role-policy --role-name "$role" --policy-name $POLICY --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[$s]}"
  echo "ok $role"
}
role_of() { aws lambda get-function-configuration --function-name "$E-$1" --query Role --output text | sed 's#.*/##'; }

for n in bluesky linkedin pinterest snapchat threads tiktok x; do   # these logins renew themselves, so the worker writes
  extra=""; [ $n = linkedin ] && extra="linkedin-pages-oauth"
  grant "$(role_of $n)" "$n/* $n-oauth $extra dropbox" "$n" "$n"
done
for n in mastodon meta substack; do grant "$(role_of $n)" "$n/* $n-oauth dropbox" "$n" ""; done
grant "$(role_of gmb)" "gmb/* google-oauth dropbox" "" ""
grant "$(role_of youtube-upload)" "youtube/* google-oauth dropbox" "" ""
grant "$(role_of dropbox-sync)" "dropbox" "" ""
grant "$(role_of dropbox-upload)" "dropbox" "" ""
NETS="bluesky gmb linkedin mastodon meta pinterest reddit snapchat substack threads tiktok x youtube"
# The website reads every app key and login except the database password, and renews X and Reddit logins on a test post.
aws iam put-role-policy --role-name $E-amplify-compute --policy-name $POLICY --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[
  {\"Effect\":\"Allow\",\"Action\":[\"ssm:GetParameter\",\"ssm:GetParametersByPath\"],\"Resource\":\"$P/*\"},
  {\"Effect\":\"Allow\",\"Action\":\"ssm:PutParameter\",\"Resource\":[\"$P/x/*\",\"$P/reddit/*\"]},
  {\"Effect\":\"Deny\",\"Action\":\"ssm:*\",\"Resource\":\"$P/rds\"}]}"
echo "ok $E-amplify-compute"

echo "helper Lambda"
if ! aws iam get-role --role-name $HELPER-role >/dev/null 2>&1; then
  aws iam create-role --role-name $HELPER-role --description "Elettro OS: Parameter Store access for the dev-api" \
    --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
fi
aws iam attach-role-policy --role-name $HELPER-role --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
grant $HELPER-role "*" "$NETS" "$NETS"
if aws lambda get-function --function-name $HELPER >/dev/null 2>&1; then
  aws lambda update-function-code --function-name $HELPER --zip-file "fileb://$ZIP" --query LastModified --output text
else
  sleep 10   # a new role needs a moment
  aws lambda create-function --function-name $HELPER --runtime nodejs24.x --handler index.handler --memory-size 256 --timeout 15 \
    --role arn:aws:iam::$A:role/$HELPER-role --zip-file "fileb://$ZIP" --query FunctionArn --output text
fi
aws lambda wait function-updated --function-name $HELPER
API_ROLE=$(role_of api)
aws iam put-role-policy --role-name "$API_ROLE" --policy-name ElettroBrandOSDevInvokeSecretStore --policy-document \
  "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"lambda:InvokeFunction\",\"Resource\":\"arn:aws:lambda:$R:$A:function:$HELPER\"}]}"
echo "ok $API_ROLE may call $HELPER"
