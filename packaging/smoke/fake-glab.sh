#!/bin/sh
# Fixture twin of fake-gh.sh for the GitLab CLI (`glab`): use it with COLONY_GLAB_BIN=<this file>
# on a folder whose provider resolves to GitLab (`git.provider: gitlab` in
# .cursor/agent-kit.config.json, or an origin host other than github.com). Every call is
# appended to glab-proof.txt in the working folder, and the GLAB_* / NO_COLOR environment of
# each spawn to glab-env.txt, so a test can prove telemetry is off on every call.
# Canned answers (glab 1.133 -F json shapes, example names): MR 41 feat/export -> staging is
# ready with a green pipeline; MR 42 comes from a fork (project 8) and conflicts; MR 44 is
# staging -> main (a promote) with its pipeline running; pipeline 5003 failed. FAKE_GLAB_MERGE_METHOD
# (default merge) and FAKE_GLAB_SQUASH_OPTION (default default_off) set the project settings.
# It reads no credentials and makes no network call.
printf '%s\n' "$*" >> glab-proof.txt
printf 'GLAB_SEND_TELEMETRY=%s GLAB_NO_PROMPT=%s GLAB_CHECK_UPDATE=%s GLAB_SHOW_WHATS_NEW=%s NO_COLOR=%s\n' "$GLAB_SEND_TELEMETRY" "$GLAB_NO_PROMPT" "$GLAB_CHECK_UPDATE" "$GLAB_SHOW_WHATS_NEW" "$NO_COLOR" >> glab-env.txt
SHA1=1111111111111111111111111111111111111111
SHA2=2222222222222222222222222222222222222222
SHA4=4444444444444444444444444444444444444444
WEB=https://gitlab.example.com/group/project
mr_json() {
  src=7 dms=mergeable conflicts=false sha=$SHA1 head=feat/export base=staging title="feat: add the export button" force=false
  case "$1" in
    42) src=8 dms=conflict conflicts=true sha=$SHA2 head=fix/uploader title="fix: race in the uploader <img src=x onerror=alert(1)>" ;;
    44) dms=ci_still_running sha=$SHA4 head=staging base=main title="Promote staging to main" ;;
  esac
  printf '{"id":90%s,"iid":%s,"project_id":7,"title":"%s","description":"Smoke MR %s","state":"opened","created_at":"2026-12-01T10:00:00.000-03:00","source_branch":"%s","target_branch":"%s","author":{"id":3,"username":"smoke","name":"Smoke Example"},"source_project_id":%s,"target_project_id":7,"labels":["smoke"],"draft":false,"detailed_merge_status":"%s","has_conflicts":%s,"sha":"%s","force_remove_source_branch":%s,"squash":false,"squash_on_merge":false,"web_url":"%s/-/merge_requests/%s","changes_count":"1","diverged_commits_count":0,"rebase_in_progress":false}' \
    "$1" "$1" "$title" "$1" "$head" "$base" "$src" "$dms" "$conflicts" "$sha" "$force" "$WEB" "$1"
}
pipeline_json() {
  case "$1" in
    5003) st=failed sha=$SHA1 ref=feat/export ;;
    5004) st=running sha=$SHA4 ref=refs/merge-requests/44/head ;;
    *) st=success sha=$SHA1 ref=refs/merge-requests/41/head ;;
  esac
  printf '{"id":%s,"iid":1%s,"project_id":7,"status":"%s","source":"merge_request_event","ref":"%s","sha":"%s","name":"","web_url":"%s/-/pipelines/%s","created_at":"2026-12-01T10:05:00.000-03:00"}' "$1" "$1" "$st" "$ref" "$sha" "$WEB" "$1"
}
has() { case " $* " in *" $FLAG "*) return 0 ;; esac; return 1; }
case "$1 $2" in
  "auth status") echo "gitlab.example.com: Logged in as smoke (fake glab)" ;;
  "mr list") printf '[%s,%s,%s]\n' "$(mr_json 41)" "$(mr_json 42)" "$(mr_json 44)" ;;
  "mr view")
    FLAG=--web
    if has "$@"; then echo "Opening $WEB/-/merge_requests/$3 in your browser."; else mr_json "$3"; echo; fi ;;
  "mr diff") printf 'diff --git a/smoke.txt b/smoke.txt\nindex 0000000..1111111 100644\n--- a/smoke.txt\n+++ b/smoke.txt\n@@ -1 +1 @@\n-old line\n+new line from MR %s\n' "$3" ;;
  "mr merge") echo "Merged merge request !$3 (fake glab)" ;;
  "mr rebase") echo "Rebased merge request !$3 (fake glab)" ;;
  "mr close") echo "Closed merge request !$3 (fake glab)" ;;
  "mr create") echo "$WEB/-/merge_requests/45 (fake glab: created)" ;;
  "ci list") printf '[%s,%s,%s]\n' "$(pipeline_json 5004)" "$(pipeline_json 5003)" "$(pipeline_json 5002)" ;;
  "ci get")
    FLAG=json
    case "$3" in
      --merge-request) id=5002; [ "$4" = 44 ] && id=5004 ;;
      -p) id=$4 ;;
      *) echo "fake glab: unsupported: $*" >&2; exit 2 ;;
    esac
    if has "$@"; then
      pipeline_json "$id" | sed 's/}$/,"jobs":[{"id":70001,"name":"build","stage":"build","status":"success","allow_failure":false,"web_url":"https:\/\/gitlab.example.com\/group\/project\/-\/jobs\/70001"},{"id":70002,"name":"lint","stage":"test","status":"failed","allow_failure":true,"web_url":"https:\/\/gitlab.example.com\/group\/project\/-\/jobs\/70002"}]}/'
      echo
    else
      printf 'Pipeline #%s (fake glab)\nbuild  success\nlint   failed (allowed to fail)\n' "$id"
    fi ;;
  "api projects/7") printf '{"id":7,"merge_method":"%s","squash_option":"%s","remove_source_branch_after_merge":false}\n' "${FAKE_GLAB_MERGE_METHOD:-merge}" "${FAKE_GLAB_SQUASH_OPTION:-default_off}" ;;
  "api --method")
    case "$3 $4" in
      "POST projects/7/pipelines/"*"/retry") echo '{"id":5003,"status":"pending"}' ;;
      *) echo "fake glab: unsupported: $*" >&2; exit 2 ;;
    esac ;;
  *) echo "fake glab: unsupported: $*" >&2; exit 2 ;;
esac
