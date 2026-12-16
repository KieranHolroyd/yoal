---
title: Notifications and activity
description: The bell in the dashboard header: running jobs, what happened while you were away, things that need a decision, and how each reaches you.
---

The bell at the top right of the dashboard is where Yoal tells you things. It holds three kinds of item: **activity** (jobs that are running or just finished), **notifications** (things that happened, such as a failed deploy or a finished update) and **notices** (conditions that need a decision until they are resolved, such as an update waiting to be installed). This page covers what each one is, how to follow a job, and how to choose what reaches you outside the dashboard.

## The bell

The number on the bell counts unread notifications plus notices that warn or need a decision. It turns red when something is critical, such as a suspended organisation. A spinning ring around the bell means work is running.

Click it to open the panel. It has two tabs:

| Tab | What it shows |
|---|---|
| **Inbox** | **Needs attention** (notices), then notifications grouped by day, then **This session**: every message the dashboard showed you in this browser tab, so a pop-up you missed can be read again. |
| **Activity** | **Running now**, with progress, steps and an estimate of the time left, then **Recently finished**. Uploads and log downloads running in your browser appear here too. |

Hover a notification to mark it read or unread, snooze it (1 hour, 4 hours, tomorrow morning or next week) or archive it. **Mark all read** clears the count. **All notifications** and **All activity** at the bottom open the full pages.

## Activity

Deploys from git, pipeline runs, mass actions (such as deleting several projects), database backups (scheduled ones too), restores, database and storage moves, failovers, fleet updates, node updates, node drains, machines joining, HA drills, disk and disk-pool work and speed tests, Kubernetes installs and cluster starts, Yoal updates and platform settings changes all show up as activity while they work. Pages that show this work update by themselves when it moves on. A scheduled backup only notifies you if it fails. Each one shows who started it, what it is working on, and a link to where it happens.

- **Notify me when done** (the bell icon on a running job) sends you a notification when it finishes, even if you have closed the tab. Jobs you start are followed automatically; turn that off in preferences if you prefer to choose.
- **Stop** appears when the job can be stopped safely. Stopping a machine join that is still waiting withdraws its join command, so it no longer works.
- **Activity** in the panel, or **Observe → Activity** in the sidebar, lists every job you can see, filtered by status, kind, project or "started by me". Open one for its steps, details and log.

Finished jobs are kept for the operation history period set in Platform → Retention & defaults.

## Notifications

Notifications go to the people who can act on them:

| Topic | Who receives it |
|---|---|
| A job you follow finished or failed | You |
| Git build failed | Members who can read builds |
| Deployment promoted to production, or rolled back | Members who can read deployments |
| Backup failed | Members who can read databases |
| Scheduled job failed, paused or recovered | Members who can read cron schedules |
| Alert firing or resolved | Members who can read alerts; built-in system alerts go to platform admins |
| Update available, update finished | Platform admins who can manage updates |
| Access requests and decisions, access reviews | The approvers, the requester or the reviewer |

You are never notified about something you did yourself, except when a job you started finishes. The same message repeating, such as a backup that keeps failing, folds into one line with a count. Notifications are kept for 30 days.

## Notices

A notice stays in **Needs attention** until its condition clears: an update is available or needs approval for database changes, storage has not been set up, there are changes in What's new to review, or the platform runs in shared-domain mode. Some can be hidden with the cross; a hidden notice comes back only when it changes, for example when a newer release comes out. A suspended or deleting organisation also shows as a banner above every page.

## Choosing what reaches you

Open **Settings → Notification preferences**, or use the sliders icon in the panel. For each topic choose:

- **In app**: the bell (access and organisation topics always stay on).
- **Push**: Web Push to devices you registered in Platform → Notification channels (shown only when the server has push set up).
- **Email**: to your account's email address (shown only when the server can send email).

**Quiet hours** hold push and email between two times in the time zone you pick. Push is skipped; email waits and arrives as one message when your quiet hours end, listing only what you haven't read yet. Everything still lands in the bell, and critical messages always go through.

The **daily digest** is an optional email, once a day at the hour and time zone you choose, listing what is still unread from topics you get neither by push nor by email. If there is nothing to list, no email is sent. It needs email to be set up on the server and an email address on your account. **Desktop notifications** show a system notification when the dashboard is open in a background tab. Your browser asks for permission the first time.

Changes save as you make them. These settings are yours alone; the organisation's alert channels are configured in Platform → Notification channels and on the [Alerts](/observe/alerts) page.

## From the API

Everything in the panel is available over the REST API for the signed-in caller: `GET /api/v1/inbox` for a snapshot, `GET /api/v1/inbox/stream` for live updates, and `/api/v1/activities`, `/api/v1/notifications` and `/api/v1/notifications/preferences`. See the [REST API](/clients/rest-api) page.
