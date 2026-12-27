# Working with a team

A workspace in the OpenBoard desktop app can be shared. Everybody works in it at the same time, and each computer keeps its own copy, so it also works without a connection. The copies meet on a team server. This guide covers the two ways to get one, and working with it. To run a server on a machine that is always on, see [Running a team server](SELF-HOSTING.md).

## Join a team

You need an invite link from somebody who runs the server or manages the workspace.

1. Open the link. If it starts with `teamboard://`, OpenBoard opens with the link filled in. If nothing opens, choose **Join a server…** in OpenBoard and paste the link. It is on the welcome screen, and under **Add workspace…** in the menu at the top of the sidebar.
   If you are filling in a form in OpenBoard, the link waits until you close it.
2. Check the server's address and choose **Continue**. OpenBoard sends nothing to the server before that.
3. Create your account, or sign in if you already have one on this server.

OpenBoard then copies the workspace to your computer. You can work in each project as soon as it has arrived. Your other workspaces stay as they are, and you switch between them in the menu at the top of the sidebar.

If you have an account already, the server's address is enough. Type it in place of the link.

An invite works once and for seven days. Ask for a new one if yours is refused.

## Host a team server in the app

Your computer can be the server, with nothing else to install. Teammates sync while your computer is on, awake, and OpenBoard is open. The rest of the time they keep working on their own copies.

1. Choose **Host a server…** on the welcome screen, or under **Add workspace…** in the menu at the top of the sidebar.
2. Fill in your name, email, a password and a name for the workspace. The account is on your own server only.
3. Choose **Create account and start hosting**. Windows or macOS may ask whether OpenBoard may accept incoming connections. Allow it on private networks, or nobody can reach the server.
4. Send the invite link to one teammate. For more people, choose **Members and invites…** and make a link for each.

Send invite links over a channel you trust. Besides the invite, the link holds the fingerprint of your server's certificate, which is how your teammates' computers know that they talk to yours. Joining by address alone doesn't work with a server in the app.

The server works on your local network. For teammates on other networks, there are three ways:

- **A VPN such as Tailscale** on each computer. The invite link holds your computer's local address, which teammates elsewhere can't reach. Find the VPN's address in **Settings › Hosting**, and put it in the link in place of the local one before you send it. Change only the numbers of the address, and leave the rest of the link as it is.
- **A port forwarded in your router**, to the server's port on your computer. Put your public address in the link in the same way. This makes the server reachable from the whole internet, and it doesn't work with every internet provider. OpenBoard never changes your router.
- **A server that is always on**, with its own domain. See [Running a team server](SELF-HOSTING.md). It suits a team that is spread out, as nobody's computer has to stay on.

**Settings › Hosting** turns the server off and on, keeps the computer awake while it runs, and changes the port. The port is 7443 unless you choose another. Changing it cuts off everybody who joined at the old one, until you change it back or they join again. The same happens when your computer gets a new address on the network, so give it a fixed one in your router if you can.

If you removed a workspace of your own server from this computer, the server still has it. Choose **Host a server…** again, then **Sign in to your server…**, with the account you made when you started hosting. If the server is off, the same page turns it on.

The server can be reached at your computer's IPv4 addresses only, not over IPv6.

Everything the server keeps is in the folder `Server`, in OpenBoard's data folder. To back it up, turn the server off and copy that folder.

## Share a workspace you have

A workspace that is only on your computer can move to a server with everything in it. Open it and choose **Share this workspace…** in the menu at the top of the sidebar, then choose a server or host one here. You keep working in a synced copy.

Members of the workspace see all of its projects. Connectors, repository folders and backups stay on your computer.

## While you work

The line at the bottom of the sidebar shows how the sync goes. Choose it for details.

- **Synced**: what you see is what the team has. Changes by others show within about a second.
- **Offline**: the server can't be reached. Keep working. The line counts the edits that wait, and OpenBoard sends them when the server is back.
- **Signed out**: your session on this computer was ended. Sign in again to go on. Edits you make meanwhile are kept.

When two people change the same thing, the later edit wins, and the other one stays in the item's History. Two people can both change one item without a conflict as long as they change different fields.

Sometimes the server can't take an edit, for example when a teammate has deleted the item meanwhile. Your screen then shows what the server has, and the line at the bottom says how many edits were refused. Choose it to read and copy what you typed.

Agents that claim work items through the `openboard` command need a connection, because the server decides who holds an item.

## Leave

**Settings › Workspace › Leave server…** stops syncing. You choose what happens to the copy on your computer:

- **Keep a copy on this computer** turns it into a workspace of your own. It no longer syncs.
- **Remove it from this computer** deletes the copy. The team keeps theirs. The copy's backups and connectors on this computer are deleted too, including the backup OpenBoard made before you shared the workspace. The first workspace you had in OpenBoard is an exception: its backups and connectors stay in OpenBoard's data folder, and the connectors are turned off. The dialog says which of the two applies.

You can also give up your membership in the same dialog. You then need a new invite to come back.
