from django.contrib.auth.models import AbstractUser
from django.db import models

class CustomUser(AbstractUser):
    email = models.EmailField(unique=True)
    name = models.CharField(max_length=30)
    surname = models.CharField(max_length=30)
    phone_number = models.CharField(max_length=30, default=None, blank=True, null=True)

    # Set username to be non-unique
    username = models.CharField(max_length=30, unique=False)

    USERNAME_FIELD = 'email'
    REQUIRED_FIELDS = ['name', 'surname', 'username']

    def delete(self, *args, **kwargs):
        """Reservations stay in the records of the salon: the foreign key would delete them with the account.
        A queryset does not call this, delete accounts one by one."""
        self.reservation_set.update(user=None)
        return super().delete(*args, **kwargs)