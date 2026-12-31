import { useCallback, useEffect, useRef, useState } from 'react';
import * as adminApi from '../../api/admin';
import type { AdminGroup, AdminUser } from '../../api/admin';
import { useErrorHandler } from '../../hooks/useErrorHandler';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { useLoadingState } from '../../hooks/useLoadingState';
import { createLogger } from '../../utils/logger';

const log = createLogger('UsersGroups');

interface UserFormData {
  username: string;
  password: string;
  email: string;
  isAdmin: boolean;
}

interface GroupFormData {
  name: string;
  memberIds: string[];
}

export const useUsersGroupsController = () => {
  const { handleError } = useErrorHandler();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [groups, setGroups] = useState<AdminGroup[]>([]);
  const [showCreateUser, setShowCreateUser] = useState(false);
  const [createUserInstanceKey, setCreateUserInstanceKey] = useState(0);
  const [editingUser, setEditingUser] = useState<AdminUser | null>(null);
  const [editingGroup, setEditingGroup] = useState<AdminGroup | null>(null);
  const [newGroup, setNewGroup] = useState('');
  const isCreatingGroupRef = useRef(false);
  const createUserOwner = useLatestRequest();
  const editUserOwner = useLatestRequest();
  const editGroupOwner = useLatestRequest();

  const { loading, error: loadError, execute: runLoad } = useLoadingState({ initialLoading: true });
  const {
    loading: isCreatingUser,
    error: createUserError,
    execute: runCreateUser,
    clearError: clearCreateUserError,
  } = useLoadingState();
  const {
    loading: isUpdatingUser,
    error: editUserError,
    execute: runUpdateUser,
    clearError: clearEditUserError,
  } = useLoadingState();
  const { loading: isCreatingGroup, execute: runCreateGroup } = useLoadingState();
  const {
    loading: isUpdatingGroup,
    error: editGroupError,
    execute: runUpdateGroup,
    clearError: clearEditGroupError,
  } = useLoadingState();

  const loadData = useCallback(
    () =>
      runLoad(async () => {
        const [usersData, groupsData] = await Promise.all([
          adminApi.getUsers(),
          adminApi.getGroups(),
        ]);
        setUsers(usersData);
        setGroups(groupsData);
      }),
    [runLoad]
  );

  useEffect(() => {
    loadData();
  }, [loadData]);

  const openCreateUser = useCallback(() => {
    createUserOwner.invalidate();
    setCreateUserInstanceKey((key) => key + 1);
    setShowCreateUser(true);
    clearCreateUserError();
  }, [clearCreateUserError, createUserOwner]);

  const closeCreateUser = useCallback(() => {
    createUserOwner.invalidate();
    setShowCreateUser(false);
  }, [createUserOwner]);

  const handleCreateUser = useCallback(
    async (data: UserFormData) => {
      if (!data.username.trim() || !data.password.trim() || !data.email.trim()) return;
      const token = createUserOwner.begin();

      const result = await runCreateUser(async () => {
        try {
          await adminApi.createUser({
            username: data.username.trim(),
            password: data.password,
            email: data.email.trim(),
            isAdmin: data.isAdmin,
          });
        } catch (err) {
          if (!createUserOwner.isCurrent(token)) return;
          throw err;
        }
      });

      if (result !== null && createUserOwner.isCurrent(token)) {
        setShowCreateUser(false);
        loadData();
      }
    },
    [createUserOwner, loadData, runCreateUser]
  );

  const handleEditUser = useCallback(
    (user: AdminUser) => {
      editUserOwner.invalidate();
      setEditingUser(user);
      clearEditUserError();
    },
    [clearEditUserError, editUserOwner]
  );

  const closeEditUser = useCallback(() => {
    editUserOwner.invalidate();
    setEditingUser(null);
  }, [editUserOwner]);

  const handleUpdateUser = useCallback(
    async (data: UserFormData) => {
      if (!editingUser) return;
      const targetUserId = editingUser.id;
      const token = editUserOwner.begin();

      const updateData: adminApi.UpdateUserRequest = {};

      if (data.username !== editingUser.username) {
        updateData.username = data.username;
      }
      if (data.email !== (editingUser.email || '')) {
        updateData.email = data.email || undefined;
      }
      if (data.isAdmin !== editingUser.isAdmin) {
        updateData.isAdmin = data.isAdmin;
      }
      if (data.password) {
        updateData.password = data.password;
      }

      const result = await runUpdateUser(async () => {
        try {
          await adminApi.updateUser(targetUserId, updateData);
        } catch (err) {
          if (!editUserOwner.isCurrent(token)) return;
          throw err;
        }
      });

      if (result !== null && editUserOwner.isCurrent(token)) {
        setEditingUser(null);
        loadData();
      }
    },
    [editUserOwner, editingUser, loadData, runUpdateUser]
  );

  const handleDeleteUser = useCallback(
    async (user: AdminUser) => {
      if (!window.confirm(`Are you sure you want to delete user "${user.username}"? This action cannot be undone.`)) {
        return;
      }

      try {
        await adminApi.deleteUser(user.id);
        loadData();
      } catch (error) {
        log.error('Delete user error', { error });
        handleError(error, 'Delete User Failed');
      }
    },
    [handleError, loadData]
  );

  const handleCreateGroup = useCallback(async () => {
    if (!newGroup.trim() || isCreatingGroupRef.current) return;

    isCreatingGroupRef.current = true;
    try {
      const result = await runCreateGroup(async () => {
        await adminApi.createGroup({ name: newGroup.trim() });
      });

      if (result !== null) {
        setNewGroup('');
        loadData();
      }
    } finally {
      isCreatingGroupRef.current = false;
    }
  }, [loadData, newGroup, runCreateGroup]);

  const handleEditGroup = useCallback(
    (group: AdminGroup) => {
      editGroupOwner.invalidate();
      setEditingGroup(group);
      clearEditGroupError();
    },
    [clearEditGroupError, editGroupOwner]
  );

  const closeEditGroup = useCallback(() => {
    editGroupOwner.invalidate();
    setEditingGroup(null);
  }, [editGroupOwner]);

  const handleUpdateGroup = useCallback(
    async (data: GroupFormData) => {
      if (!editingGroup) return;
      const targetGroupId = editingGroup.id;
      const token = editGroupOwner.begin();

      const result = await runUpdateGroup(async () => {
        try {
          await adminApi.updateGroup(targetGroupId, {
            name: data.name,
            memberIds: data.memberIds,
          });
        } catch (err) {
          if (!editGroupOwner.isCurrent(token)) return;
          throw err;
        }
      });

      if (result !== null && editGroupOwner.isCurrent(token)) {
        setEditingGroup(null);
        loadData();
      }
    },
    [editGroupOwner, editingGroup, loadData, runUpdateGroup]
  );

  const handleDeleteGroup = useCallback(
    async (group: AdminGroup) => {
      if (!window.confirm(`Are you sure you want to delete group "${group.name}"? This action cannot be undone.`)) {
        return;
      }

      try {
        await adminApi.deleteGroup(group.id);
        loadData();
      } catch (error) {
        log.error('Delete group error', { error });
        handleError(error, 'Delete Group Failed');
      }
    },
    [handleError, loadData]
  );

  return {
    users,
    groups,
    loading,
    loadError,
    retryLoad: loadData,
    showCreateUser,
    createUserInstanceKey,
    editingUser,
    editingGroup,
    newGroup,
    isCreatingUser,
    createUserError,
    isUpdatingUser,
    editUserError,
    isCreatingGroup,
    isUpdatingGroup,
    editGroupError,
    setNewGroup,
    openCreateUser,
    closeCreateUser,
    handleCreateUser,
    handleEditUser,
    closeEditUser,
    handleUpdateUser,
    handleDeleteUser,
    handleCreateGroup,
    handleEditGroup,
    closeEditGroup,
    handleUpdateGroup,
    handleDeleteGroup,
  };
};

export type UsersGroupsController = ReturnType<typeof useUsersGroupsController>;
