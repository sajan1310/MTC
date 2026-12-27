-- One super admin: whoever provides the system (DEPLOYMENT.md, "Who Sees
-- What"). The app never makes one; this holds for the server's command line
-- and for an UPDATE by hand too. A deactivated one does not count, so that the
-- role can be handed over.
--
-- A database that has several keeps them, because only a person knows which one
-- is meant. scripts/super_admin.py with --replace settles it, and makes the
-- index then.
DO $$
BEGIN
    IF (SELECT count(*) FROM public.users
        WHERE role = 'super_admin' AND deleted_at IS NULL) <= 1 THEN
        CREATE UNIQUE INDEX IF NOT EXISTS users_one_super_admin
            ON public.users (role)
            WHERE role = 'super_admin' AND deleted_at IS NULL;
    ELSE
        RAISE WARNING 'Several super admins. Settle on one: deploy/super-admin.sh you@example.com --replace';
    END IF;
END $$;
