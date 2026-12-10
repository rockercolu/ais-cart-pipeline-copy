# Invitation response privacy

Uninvited and incorrect-password login failures return the same 401 error code and message. Valid-format signup attempts return the same acknowledgement for invited/uninvited addresses and do not immediately issue a session. Uninvited users never reach account creation.

After creating an invited account, complete any email confirmation requested by Supabase, then use Sign in. Signup no longer automatically signs you in, even if the provider returns a session immediately. Existing signed-in sessions and password-reset behavior are unchanged.

This removes the explicit response/status oracle; it is not a constant-time guarantee or a claim to hide provider availability or timing differences. Successful sign-in still requires an invited account and valid credentials. Format validation and service-configuration errors remain explicit.

Tests compare complete status, headers and response bodies for uninvited and wrong-password logins, and for invited/uninvited signup acknowledgements. Existing cookie, account-switching and reset suites still apply.
