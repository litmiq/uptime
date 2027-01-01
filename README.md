# Litmiq uptime

Checks public Litmiq routes every five minutes. Sends an email after two consecutive failures and another when the route recovers.

Monitoring state is stored on the `state` branch and is written only when it changes. That branch also receives a keepalive commit every 30 days to keep the scheduled workflow active.
